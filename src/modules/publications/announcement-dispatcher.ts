import { renderManualAnnouncement } from './announcement-presentation.js';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { Clock } from '../../core/clock.js';
import { LockLostError, NotAuthorizedError } from '../../core/errors.js';
import type { InstanceLock } from '../../core/instance-lock.js';
import type { TombstoneStore } from '../../core/tombstones.js';
import type { SettingsService } from '../../config/settings-service.js';
import type { AuditRepository } from '../../db/repositories/audit-repository.js';
import type { OutboxJobRow } from '../../db/repositories/outbox-repository.js';
import { resolveActorTier, type InteractionActor } from '../admin/tiers.js';
import {
  readPublication,
  searchAnnouncement,
  snowflake,
  type HistoryPage,
  type HistoryResult,
} from './announcement-history.js';

const reservation = z.object({
  guildId: snowflake,
  channelId: snowflake,
  streamId: z.number().int().positive().nullable(),
  manualText: z.string().min(1).max(2000).optional(),
  marker: z.string().min(1).max(2048),
  recovered: z.boolean(),
  sendStarted: z.boolean().optional(),
});
const provenUnsent = z.object({ sendStarted: z.literal(false) });

function readJson(value: string | undefined): unknown {
  try {
    return value === undefined ? undefined : (JSON.parse(value) as unknown);
  } catch {
    return undefined;
  }
}

type Reservation = z.infer<typeof reservation>;
type Found = Extract<HistoryResult, { kind: 'found' }>;
const delays = [30_000, 60_000, 120_000, 240_000];
const maxAttempts = delays.length + 1;
const owns = `AND ? = (SELECT owner_instance_id FROM instance_lock WHERE id = 1)
  AND ? = (SELECT ownership_epoch FROM instance_lock WHERE id = 1)`;

export type SendResult =
  | { kind: 'accepted'; message: unknown }
  | { kind: 'not-delivered'; permanent?: boolean; retryAfterMs?: number }
  | { kind: 'unknown' };

export interface AnnouncementBody {
  embeds?: [{ title: string; footer: { text: string } }];
  flags?: number;
  components?: unknown[];
  content?: string;
  allowed_mentions: { parse: []; roles?: string[] };
}

/**
 * Publication transport port. One send call makes at most one POST
 * attempt: the adapter must not retry internally, because a transport
 * retry would bypass the P2-D06 schedule and the fence rechecks around
 * each external call. Ambiguous outcomes are reported as `unknown` and
 * reconciled through history, never blindly retried.
 *
 * `fence`, when supplied, is invoked by the adapter immediately
 * before the actual POST / history request, after any preliminary
 * awaits (destination verification, permission checks). A fence
 * failure propagates to the caller — it is never classified as a
 * transport outcome.
 */
export interface AnnouncementGateway {
  readonly botUserId: string;
  send(
    channel: string,
    body: AnnouncementBody,
    signal: AbortSignal,
    fence?: () => void,
  ): Promise<SendResult>;
  history(
    channel: string,
    before: string | undefined,
    signal: AbortSignal,
    fence?: () => void,
  ): Promise<HistoryPage>;
}

interface Options {
  db: Database.Database;
  clock: Clock;
  lock: Pick<InstanceLock, 'instanceId' | 'ownershipEpoch' | 'verifyOwnership' | 'markLost'>;
  tombstones: Pick<
    TombstoneStore,
    'canPublish' | 'hasKnownPublicationGate' | 'privacyGeneration' | 'scrubProviderText'
  >;
  settings: SettingsService;
  audit: AuditRepository;
  /** The same serialized executor used by purge and the existing dashboard lifecycle. */
  runExclusive<T>(work: () => Promise<T>): Promise<T>;
  guildId: string;
  gateway: AnnouncementGateway;
}

interface Fence {
  owner: string;
  epoch: number;
  privacy: number;
  signal: AbortSignal;
  readOnly?: boolean;
}

class PublicationBlocked extends Error {}

/**
 * Whether the announcement consumer may poll. Collection and consumer
 * activation are one owner decision for this deployment: the gate
 * stays unset until the Product Owner approves activation, so a
 * default startup sends nothing (safe disabled startup, Issue #40).
 * Disposition is deliberately not gated by this — owner-only
 * under-gate recovery must work while collection is off.
 */
export function announcementDispatchEnabled(settings: Pick<SettingsService, 'get'>): boolean {
  return settings.get('announcement_collection_enabled') === 'true';
}

/**
 * Fenced announcement dispatch. Production composition installs the
 * Discord transport adapter, but polling stays disabled until the
 * owner enables announcement collection (Issue #40); disposition
 * (including owner-only under-gate read-only recovery) is available
 * regardless, because recovery must work while collection is off.
 */
export class AnnouncementDispatcher {
  private stopped = false;

  constructor(private readonly options: Options) {
    if (!snowflake.safeParse(options.gateway.botUserId).success)
      throw new Error('Invalid announcement gateway');
  }

  /**
   * Claim or reconcile one eligible job under the shared purge exclusion.
   * `gate`, when supplied, is rechecked inside the executor turn —
   * after any queue wait — so disabling collection (or losing the
   * Discord connection) while a poll is queued prevents new claims
   * and sends. An already-initiated POST is never cancelled by the
   * gate; it reconciles as an ambiguous outcome instead.
   */
  poll(signal: AbortSignal, gate?: () => boolean): Promise<void> {
    return this.options.runExclusive(async () => {
      try {
        if (gate !== undefined && !gate()) return;
        const fence = this.openFence(signal);
        const now = this.options.clock.now();
        const job = this.options.db
          .prepare(
            `SELECT * FROM outbox_jobs WHERE kind = 'announce' AND
             (state = 'dispatching' OR (state = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)))
           ORDER BY state = 'dispatching' DESC, created_at, id LIMIT 1`,
          )
          .get(now) as OutboxJobRow | undefined;
        if (job === undefined) return;
        await this.process(job, fence, gate);
      } catch (error) {
        if (!(error instanceof PublicationBlocked)) throw error;
      }
    });
  }

  /**
   * An explicit audited disposition can abandon or recheck a parked job.
   * Under restore/purge gates, only the guild owner may use read-only recheck.
   *
   * An interrupted `dispatching` row (crash or timeout after the
   * send-start record committed) is recoverable here too, owner-only
   * and read-only: recheck adopts exact history evidence, parks
   * unresolved evidence as `needs_review`, and never posts, clears a
   * marker, or abandons blindly. This path works while collection is
   * disabled, when ordinary polling cannot reconcile the row.
   */
  disposition(
    actor: InteractionActor,
    jobId: number,
    action: 'abandon' | 'recheck',
    signal: AbortSignal,
  ): Promise<void> {
    return this.options.runExclusive(async () => {
      const tier = resolveActorTier(actor, this.options.settings);
      const underGate = !this.options.tombstones.canPublish();
      const knownGate = this.options.tombstones.hasKnownPublicationGate();
      const job = this.options.db
        .prepare(
          "SELECT * FROM outbox_jobs WHERE id = ? AND kind = 'announce' AND state IN ('needs_review', 'dispatching')",
        )
        .get(jobId) as OutboxJobRow | undefined;
      if (
        tier === 'member' ||
        (underGate && (!knownGate || tier !== 'owner' || action !== 'recheck')) ||
        (job?.state === 'dispatching' && (tier !== 'owner' || action !== 'recheck'))
      ) {
        this.options.audit.record(
          { actorId: actor.userId, action: 'announcement.disposition.denied', detail: {} },
          this.options.clock.now(),
        );
        throw new NotAuthorizedError();
      }
      const fence = underGate ? this.openReadFence(signal) : this.openFence(signal);
      if (job === undefined) return;
      const payload = this.parse(job);
      const mayAbandon = provenUnsent.safeParse(readJson(job.payload)).success;
      if (action === 'recheck' && payload === undefined && job.state === 'dispatching') {
        this.options.db.transaction(() => {
          this.audit(job.id, actor.userId, 'announcement.disposition', action);
          this.park(job, fence, 'invalid-reservation');
        })();
        return;
      }
      // Reassign an interrupted claim to the current epoch before the
      // read, mirroring poll reconciliation; the conditional
      // transition preserves the epoch/claim checks on every outcome.
      let claimed = job;
      if (action === 'recheck' && job.state === 'dispatching') {
        this.transition(job, fence, 'dispatching', job.payload);
        claimed = { ...job, claimed_by: fence.owner, claiming_epoch: fence.epoch };
      }
      const result =
        action === 'recheck' && payload !== undefined
          ? await this.search(claimed, payload, fence)
          : undefined;
      this.guard(fence);
      this.options.db.transaction(() => {
        this.audit(
          job.id,
          actor.userId,
          'announcement.disposition',
          action === 'abandon' && !mayAbandon ? 'abandon-refused-unresolved' : action,
        );
        if (action === 'abandon' && mayAbandon) this.transition(job, fence, 'dead', job.payload);
        else if (result?.kind === 'found') this.complete(claimed, fence, result, true);
        else if (result?.kind === 'absent' && payload?.sendStarted === false) {
          this.retry(claimed, fence);
          this.audit(job.id, 'system', 'announcement.reconciliation', 'confirmed-missing');
        } else if (result?.kind === 'absent' && job.state === 'dispatching')
          this.park(claimed, fence, 'possible-late-acceptance');
        else if (result?.kind === 'uncertain') this.park(claimed, fence, result.reason);
      })();
    });
  }

  private openFence(signal: AbortSignal): Fence {
    const { lock, tombstones } = this.options;
    const epoch = lock.ownershipEpoch;
    if (this.stopped || epoch === undefined || !lock.verifyOwnership()) this.lost();
    const fence = { owner: lock.instanceId, epoch, privacy: tombstones.privacyGeneration, signal };
    this.guard(fence);
    return fence;
  }

  private openReadFence(signal: AbortSignal): Fence {
    const { lock, tombstones } = this.options;
    const epoch = lock.ownershipEpoch;
    if (this.stopped || epoch === undefined || !lock.verifyOwnership()) this.lost();
    const fence = {
      owner: lock.instanceId,
      epoch,
      privacy: tombstones.privacyGeneration,
      signal,
      readOnly: true,
    };
    this.guard(fence);
    return fence;
  }

  private guard(fence: Fence): void {
    const { lock, tombstones } = this.options;
    if (this.stopped || lock.ownershipEpoch !== fence.epoch || !lock.verifyOwnership()) this.lost();
    if (
      fence.signal.aborted ||
      (fence.readOnly ? !tombstones.hasKnownPublicationGate() : !tombstones.canPublish()) ||
      tombstones.privacyGeneration !== fence.privacy
    )
      throw new PublicationBlocked();
  }

  /**
   * Reassert ownership, privacy and (for polling) current activation
   * immediately before an external request, after any preliminary
   * adapter awaits. Failures propagate — never classified as a
   * transport outcome.
   */
  private fenceCheck(fence: Fence, gate?: () => boolean): void {
    this.guard(fence);
    if (gate !== undefined && !gate()) throw new PublicationBlocked();
  }

  private lost(): never {
    this.stopped = true;
    this.options.lock.markLost('announcement-fence-lost');
    throw new LockLostError('Announcement publication ownership lost');
  }

  private parse(job: OutboxJobRow): Reservation | undefined {
    const payload = reservation.safeParse(readJson(job.payload));
    if (
      !payload.success ||
      (payload.data.streamId === null
        ? payload.data.manualText === undefined ||
          !/^announce:manual:[0-9]{16,20}$/.test(payload.data.marker)
        : payload.data.manualText !== undefined) ||
      payload.data.guildId !== this.options.guildId ||
      payload.data.marker !== job.idempotency_key ||
      (this.options.tombstones.canPublish() &&
        this.options.tombstones.scrubProviderText(payload.data.marker) !== payload.data.marker)
    )
      return undefined;
    const row = this.options.db
      .prepare(
        `SELECT id FROM publications WHERE idempotency_key = ? AND type = 'announcement'
         AND channel_id = ? AND stream_id IS ? AND message_id IS NULL AND thread_id IS NULL AND published_at IS NULL`,
      )
      .get(payload.data.marker, payload.data.channelId, payload.data.streamId);
    return row === undefined ? undefined : payload.data;
  }

  private async process(job: OutboxJobRow, fence: Fence, gate?: () => boolean): Promise<void> {
    const payload = this.parse(job);
    if (payload === undefined) {
      this.park(job, fence, 'invalid-reservation');
      return;
    }
    if (job.state === 'dispatching') {
      await this.reconcile(job, payload, fence, gate);
      return;
    }
    if (job.attempts >= maxAttempts) {
      this.transition(job, fence, 'dead', job.payload);
      return;
    }
    const claimed = this.claim(job, payload, fence);
    // A claim persists before this separate boundary. A crash after the boundary
    // can leave an unsettled POST, even when a later history window is empty.
    const sending = { ...claimed, payload: JSON.stringify({ ...payload, sendStarted: true }) };
    this.transition(claimed, fence, 'dispatching', sending.payload);
    this.guard(fence);
    let result: SendResult;
    try {
      result = await this.options.gateway.send(
        payload.channelId,
        this.body(payload),
        fence.signal,
        () => this.fenceCheck(fence, gate),
      );
    } catch (error) {
      // Fence failures propagate; they are not transport outcomes.
      if (error instanceof LockLostError || error instanceof PublicationBlocked) throw error;
      result = { kind: 'unknown' };
    }
    this.guard(fence);
    if (result.kind === 'not-delivered') {
      this.retry(sending, fence, result);
      return;
    }
    if (result.kind === 'accepted') {
      const evidence = readPublication(
        result.message,
        payload.channelId,
        this.options.gateway.botUserId,
        payload.marker,
      );
      if (evidence.kind === 'match') {
        this.complete(sending, fence, {
          kind: 'found',
          messageId: evidence.message.id,
          threadId: evidence.threadId,
          publishedAt: Date.parse(evidence.message.timestamp),
        });
        return;
      }
    }
    await this.reconcile(sending, { ...payload, sendStarted: true }, fence, gate);
  }

  private body(payload: Reservation): AnnouncementBody {
    const { settings, tombstones } = this.options;
    const footer = { text: payload.marker };
    if (payload.manualText !== undefined) {
      const content = tombstones
        .scrubProviderText(payload.manualText)
        .replace(/@(everyone|here)\b/gi, '＠$1');
      return renderManualAnnouncement({
        content,
        marker: payload.marker,
        brandingName: tombstones.scrubProviderText(settings.get('branding_name') ?? ''),
        brandingColor: settings.get('branding_color') ?? null,
        brandingFooter: tombstones.scrubProviderText(settings.get('branding_footer_text') ?? ''),
      });
    }
    const body: AnnouncementBody = {
      embeds: [{ title: payload.recovered ? 'Live now (recovered)' : 'Live now', footer }],
      allowed_mentions: { parse: [] },
    };
    if (settings.get('mentions_enabled') !== 'true') return body;
    const role = snowflake.safeParse(settings.get('mention_live_ping_role_id'));
    const allowed = z
      .array(snowflake)
      .safeParse(readJson(settings.get('mention_allowlist_role_ids')));
    if (
      role.success &&
      allowed.success &&
      allowed.data.includes(role.data) &&
      tombstones.scrubProviderText(role.data) === role.data
    ) {
      body.content = '<@&' + role.data + '>';
      body.allowed_mentions.roles = [role.data];
    }
    return body;
  }

  private claim(job: OutboxJobRow, payload: Reservation, fence: Fence): OutboxJobRow {
    this.guard(fence);
    const now = this.options.clock.now();
    const data = JSON.stringify({ ...payload, sendStarted: false });
    const result = this.options.db
      .prepare(
        `UPDATE outbox_jobs SET state = 'dispatching', attempts = attempts + 1, claimed_by = ?,
        claiming_epoch = ?, claimed_at = ?, updated_at = ?, next_attempt_at = NULL, payload = ?
        WHERE id = ? AND kind = 'announce' AND state = 'pending' AND attempts = ?
        AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ${owns}`,
      )
      .run(
        fence.owner,
        fence.epoch,
        now,
        now,
        data,
        job.id,
        job.attempts,
        now,
        fence.owner,
        fence.epoch,
      );
    if (result.changes !== 1) this.rejected(fence);
    return {
      ...job,
      state: 'dispatching',
      attempts: job.attempts + 1,
      claimed_by: fence.owner,
      claiming_epoch: fence.epoch,
      claimed_at: now,
      payload: data,
    };
  }

  private rejected(fence: Fence): never {
    this.guard(fence);
    throw new PublicationBlocked();
  }

  private transition(
    job: OutboxJobRow,
    fence: Fence,
    state: string,
    payload: string,
    next: number | null = null,
    found?: Found,
  ): void {
    this.guard(fence);
    const retaining = state === 'dispatching';
    const now = this.options.clock.now();
    const result = this.options.db
      .prepare(
        `UPDATE outbox_jobs SET state = ?, payload = ?, next_attempt_at = ?, updated_at = ?,
        claimed_by = ?, claiming_epoch = ?, claimed_at = ?, result_message_id = ?, result_thread_id = ?
        WHERE kind = 'announce' AND id = ? AND state = ? AND attempts = ?
        AND claimed_by IS ? AND claiming_epoch IS ? AND claimed_at IS ? ${owns}`,
      )
      .run(
        state,
        payload,
        next,
        now,
        retaining ? fence.owner : null,
        retaining ? fence.epoch : null,
        retaining ? job.claimed_at : null,
        found?.messageId ?? null,
        found?.threadId ?? null,
        job.id,
        job.state,
        job.attempts,
        job.claimed_by,
        job.claiming_epoch,
        job.claimed_at,
        fence.owner,
        fence.epoch,
      );
    if (result.changes !== 1) this.rejected(fence);
  }

  private retry(
    job: OutboxJobRow,
    fence: Fence,
    result?: Extract<SendResult, { kind: 'not-delivered' }>,
  ): void {
    const delay = delays[job.attempts - 1];
    const payload = this.parse(job);
    if (payload === undefined) {
      this.park(job, fence, 'invalid-reservation');
      return;
    }
    // A definitive rejection has no unsettled POST, even when its deadline
    // cannot be scheduled. Keep that proof available for an authorized recheck.
    const safeJob = { ...job, payload: JSON.stringify({ ...payload, sendStarted: false }) };
    if (result?.permanent === true || delay === undefined) {
      this.transition(safeJob, fence, 'dead', safeJob.payload);
      return;
    }
    const retryAfter = result?.retryAfterMs ?? 0;
    const selected = Math.max(delay, retryAfter);
    if (!Number.isFinite(selected) || selected < 0 || retryAfter < 0) {
      this.park(safeJob, fence, 'invalid-retry-after');
      return;
    }
    const deadline = this.options.clock.now() + Math.ceil(selected);
    if (!Number.isSafeInteger(deadline)) {
      this.park(safeJob, fence, 'invalid-retry-after');
      return;
    }
    this.transition(safeJob, fence, 'pending', safeJob.payload, deadline);
  }

  private async search(
    job: OutboxJobRow,
    payload: Reservation,
    fence: Fence,
    gate?: () => boolean,
  ): Promise<HistoryResult> {
    const upper = this.options.clock.now();
    try {
      return await searchAnnouncement({
        channel: payload.channelId,
        bot: this.options.gateway.botUserId,
        marker: payload.marker,
        createdAt: job.created_at,
        upper,
        fetch: async (before) => {
          this.guard(fence);
          const page = await this.options.gateway.history(
            payload.channelId,
            before,
            fence.signal,
            () => this.fenceCheck(fence, gate),
          );
          this.guard(fence);
          return page;
        },
      });
    } catch (error) {
      this.guard(fence);
      if (error instanceof LockLostError || error instanceof PublicationBlocked) throw error;
      return { kind: 'uncertain', reason: 'history-unavailable' };
    }
  }

  private async reconcile(
    job: OutboxJobRow,
    payload: Reservation,
    fence: Fence,
    gate?: () => boolean,
  ): Promise<void> {
    // Assign the existing uncertain claim to the current epoch without spending a new send attempt.
    this.transition(job, fence, 'dispatching', job.payload);
    const claimed = { ...job, claimed_by: fence.owner, claiming_epoch: fence.epoch };
    const result = await this.search(claimed, payload, fence, gate);
    this.options.db.transaction(() => {
      if (result.kind === 'found') this.complete(claimed, fence, result, true);
      else if (result.kind === 'absent' && payload.sendStarted === false) {
        this.retry(claimed, fence);
        this.audit(job.id, 'system', 'announcement.reconciliation', 'confirmed-missing');
      } else
        this.park(
          claimed,
          fence,
          result.kind === 'absent' ? 'possible-late-acceptance' : result.reason,
        );
    })();
  }

  private complete(job: OutboxJobRow, fence: Fence, found: Found, reconciled = false): void {
    this.options.db.transaction(() => {
      this.transition(job, fence, 'delivered', job.payload, null, found);
      const result = this.options.db
        .prepare(
          `UPDATE publications SET message_id = ?, thread_id = ?, published_at = ?
         WHERE idempotency_key = ? AND type = 'announcement' AND message_id IS NULL AND published_at IS NULL`,
        )
        .run(found.messageId, found.threadId, found.publishedAt, job.idempotency_key);
      if (result.changes !== 1) this.rejected(fence);
      if (reconciled) this.audit(job.id, 'system', 'announcement.reconciliation', 'delivered');
    })();
  }

  private park(job: OutboxJobRow, fence: Fence, reason: string): void {
    this.options.db.transaction(() => {
      const payload = this.parse(job);
      this.transition(
        job,
        fence,
        'needs_review',
        JSON.stringify({
          ...payload,
          ...(job.state === 'pending' || provenUnsent.safeParse(readJson(job.payload)).success
            ? { sendStarted: false }
            : {}),
          parkedReason: reason,
        }),
      );
      this.audit(job.id, 'system', 'announcement.reconciliation', reason);
    })();
  }

  private audit(jobId: number, actorId: string, action: string, reason: string): void {
    this.options.audit.record(
      { actorId, action, detail: { jobId, reason } },
      this.options.clock.now(),
    );
  }
}
