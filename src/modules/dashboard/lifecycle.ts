import type { SettingsService } from '../../config/settings-service.js';
import type { ActorTier } from '../../config/settings.js';
import type { Clock } from '../../core/clock.js';
import { LockLostError, NotAuthorizedError, ValidationError } from '../../core/errors.js';
import { InstanceLock } from '../../core/instance-lock.js';
import type { Logger } from '../../core/logger.js';
import type { TombstoneStore } from '../../core/tombstones.js';
import type { AuditRepository } from '../../db/repositories/audit-repository.js';
import type { DashboardStateRepository } from '../../db/repositories/dashboard-state-repository.js';
import type { OutboxRepository } from '../../db/repositories/outbox-repository.js';
import type { ScheduleInstanceRow } from '../../db/repositories/schedule-instances-repository.js';
import type { DashboardCleanupLocation, DashboardCleanupStore } from './cleanup-store.js';
import {
  describeDiscordError,
  isUnknownMessage,
  type ApiMessageShape,
  type ChannelAccess,
  type ChannelSearchResult,
  type DashboardGateway,
} from '../../discord/gateway.js';
import { isDashboardMessage, sortCandidatesNewestFirst } from './identity.js';
import {
  buildDashboardPayload,
  createDashboardNonce,
  hashFetchedDashboard,
  upcomingWindowUtcMs,
  type BuiltDashboardPayload,
  type DashboardRenderInput,
  type LinkDiagnostic,
} from './payload.js';

/**
 * Dashboard lifecycle (Phase 1, Slice 3; plan P1-01, P1-04, P1-07,
 * P1-17, P1-18, P1-21, P1-22, P1-23, P1-31, P1-32; Issue #9
 * corrective P1-R10–P1-R14).
 *
 * Owns the persistent dashboard message: post on first build, edit
 * in place, recreate when the stored message is gone, reattach on
 * restart, move between channels, and rebuild on demand. Every
 * outbound Discord call is preceded immediately by an epoch
 * verification (P1-19); ownership loss throws LockLostError, which
 * the dispatcher turns into the terminal loss path.
 *
 * Safety invariants (from the accepted plan, as corrected in Issue #9):
 * - The stored message ID in `dashboard_state` is authoritative
 *   whenever present and verified; the channel search is a recovery
 *   path only (P1-31/32).
 * - A fetched message is EDITED or DELETED only after its identity
 *   is validated (bot author + V2 container + marker last, P1-31) —
 *   a stored ID pointing at a stranger's message is never touched
 *   (P1-R12).
 * - Normal recovery creates only after confirmed deletion or
 *   authoritative absence. Explicit rebuild preserves replacement-
 *   first behavior, but durably records all old locations before the
 *   create can overwrite the active identity; failed cleanup remains
 *   tracked for rebuild retry and privacy purge.
 * - Tombstone publish gate (Slice 5, P1-24/F-5): the dispatcher
 *   gates every cycle on the tombstone store, AND the lifecycle
 *   re-checks immediately before every Discord publish (edit,
 *   adopt edit, create). A closed gate — unfinished purge,
 *   unusable key, corrupt file, standing restore marker — refuses
 *   the publish as needs-review 'tombstone-gate', never silently
 *   publishing past unverifiable tombstones. Deletions are not
 *   gated: deleting removes content, it cannot leak an identifier.
 * - A recovery search must COMPLETE authoritatively before any
 *   create; a failed or incomplete search parks needs_review and
 *   creates nothing (P1-21). The search first establishes
 *   ReadMessageHistory — a channel that returns empty history without
 *   it proves nothing (P1-R13). The 1000-message cap is the accepted
 *   bound, fail-closed on incomplete (PO decision, Dec 2 2026).
 * - A wrong-channel stored message is never treated as missing: the
 *   bot keeps operating on it in its actual channel and parks
 *   needs_review (P1-32).
 * - An ambiguous edit outcome parks needs_review and is never
 *   blindly retried (P1-23). Retries compare the LIVE message's
 *   payload hash against the intended one — if they match, the
 *   ambiguous operation DID apply (no-op); if they differ, the edit
 *   genuinely did not land (P1-R13). No exactly-once promise (D-P1-11).
 * - Creates carry a deterministic per-(channel, payload) nonce with
 *   enforce_nonce, so a retried send returns the original message
 *   instead of posting twice (P1-R13). The nonce only covers a few
 *   minutes; the recovery search is the backstop for longer windows.
 * - A durable review gate (P1-R12): while a blocking needs_review
 *   dashboard-edit job exists, automatic cycles never CREATE — only
 *   an explicit admin operation (rebuild / channel change) resolves
 *   it, and a delivered admin operation clears the stale parks.
 * - The hash check gates EDITS only — it never suppresses
 *   missing-message recovery, channel changes, or rebuilds (P1-22).
 * - State writes, setting mutations, and job parks are epoch-fenced
 *   (P1-R14): a write after an awaited call verifies ownership first,
 *   so a stale process cannot persist a message ID it no longer owns.
 */

/** An actor for a mutating lifecycle operation (changeChannel,
 * rebuild). Validated at runtime by `requireModerator` — never
 * trusted from the type alone. */
export interface DashboardActor {
  id: string;
  tier: ActorTier;
}

/** The schedule reads the lifecycle needs (structural — the lifecycle
 * does not import the schedule module's internals). */
export interface DashboardScheduleRead {
  getTimezone(): string;
  listUpcoming(fromUtcMs: number, toUtcMs: number): ScheduleInstanceRow[];
}

/** What one lifecycle cycle did to the live dashboard message. */
export type DashboardAction = 'created' | 'edited' | 'adopted' | 'no-op';

/** Outcome of one lifecycle cycle. `delivered` means the live
 * message now matches the intended payload (including `no-op`, where
 * it already did). `needs-review` means the cycle could not finish
 * safely — `reason` is a stable code, and the dashboard state is
 * unchanged or explicitly retained. `not-configured` means no
 * dashboard channel is set. `diagnostics` is present only when the
 * render dropped an invalid optional link. */
export interface EnsureResult {
  outcome: 'delivered' | 'needs-review' | 'not-configured';
  action?: DashboardAction;
  messageId?: string;
  reason?: string;
  /** Render diagnostics (invalid optional links, …) — present only
   * when non-empty; absence means the render was clean. */
  diagnostics?: LinkDiagnostic[];
}

/** Outcome of a channel change. `changed` means the old message was
 * confirmed deleted (or authoritatively absent), the setting moved,
 * and the dashboard was delivered in the new channel. `no-op` means
 * the dashboard was already in the requested channel. `needs-review`
 * means the move stopped safely — the setting is unchanged and the
 * old dashboard stays active — UNLESS `partialMove` is set: then the
 * setting DID move and the old dashboard WAS deleted, but the
 * destination create failed (P1-R19). The partial state is durable
 * (the `change-channel-delete-in-progress` barrier stays engaged)
 * and only a `/dashboard rebuild` finishes it. */
export interface ChangeChannelResult {
  outcome: 'changed' | 'no-op' | 'needs-review';
  messageId?: string;
  reason?: string;
  diagnostics?: LinkDiagnostic[];
  /** Present only when true: the setting moved but the destination
   * create failed. Absent on every clean failure, so existing
   * exact-shape assertions keep passing. */
  partialMove?: boolean;
}

/** Dependencies for the dashboard lifecycle. The lifecycle owns no
 * timers and no executor — the dispatcher serializes calls into it
 * and gates them on readiness; the lifecycle owns the Discord calls,
 * the epoch fencing, and the durable dashboard state. */
export interface DashboardLifecycleDeps {
  dashboardState: DashboardStateRepository;
  audit: AuditRepository;
  settings: SettingsService;
  schedule: DashboardScheduleRead;
  /** Optional reconciled Twitch projection, read at dispatch like schedule state. */
  live?: () => DashboardRenderInput['live'];
  gateway: DashboardGateway;
  lock: InstanceLock;
  clock: Clock;
  logger: Logger;
  guildId: string;
  /** Outbox access for the durable review gate (P1-R12): the
   * lifecycle reads parked jobs and clears them on admin success. */
  outbox: OutboxRepository;
  /** Deletion tombstones (Slice 5, P1-24/F-5): re-checked
   * immediately before every Discord publish. */
  tombstones: TombstoneStore;
  /** Durable retirement targets; kept outside dashboard_state so
   * replacement-first rebuilds cannot lose prior-channel locations. */
  cleanupStore: DashboardCleanupStore;
}

const CHANNEL_ID_PATTERN = /^\d{16,20}$/;

/** Park reasons that do NOT engage the review gate (P1-R12): the
 * dashboard was never touched, so there is no uncertain state to
 * protect. Every other parked reason — including an unknown one
 * (null, e.g. a job parked before this field existed) — blocks
 * automatic creates until an admin resolves it. `tombstone-gate`
 * (Slice 5) belongs here: the publish was refused before any
 * Discord call, so nothing is uncertain — and the refusal is
 * transient by design (the purge completes, the gate reopens), so
 * it must not leave a sticky block behind. */
const REVIEW_GATE_NON_BLOCKING = new Set([
  'not-configured',
  'invalid-channel-id',
  'tombstone-gate',
]);

/**
 * Reasons whose uncertainty is resolved by verifying the live
 * dashboard is the intended payload (P1-R10/R12/R13 follow-up): the
 * create barrier itself, a park after an ambiguous create, and a
 * park recorded when a cycle was blocked by the gate. A create that
 * succeeded, a single-candidate adopt, or a verified no-op all prove
 * the live dashboard matches the intended payload, so these three
 * are stale afterwards. Any other reason (a failed deletion, an
 * identity mismatch) is NOT in this set — only an admin operation
 * resolves those.
 */
const CREATE_INTENT_REASONS = ['create-in-progress', 'create-failed', 'review-gate'] as const;

/** Barrier reasons recorded before destructive operations (P1-R10/
 * R12/R13 follow-up). These are cleared only by a delivered admin
 * operation — an adopt or no-op never clears them, because the
 * failed deletion they record is not resolved by the dashboard
 * merely existing again. */
const REBUILD_BARRIER_REASON = 'rebuild-delete-in-progress';
const CHANGE_CHANNEL_BARRIER_REASON = 'change-channel-delete-in-progress';
const CREATE_BARRIER_REASON = 'create-in-progress';

/**
 * The dashboard lifecycle (see the module header for the safety
 * invariants: epoch fencing, identity validation, replacement-before-
 * cleanup rebuilds, bounded recovery, fetched-hash ambiguity handling,
 * operation-scoped create nonces, and the durable review gate).
 * Public entry points are `ensureDashboard` (one render cycle),
 * `reattach` (startup), `changeChannel`, and `rebuild`; every
 * outbound Discord call is preceded immediately by an epoch
 * verification, and ownership loss throws `LockLostError` for the
 * dispatcher to turn into the terminal loss path.
 */
export class DashboardLifecycle {
  constructor(private readonly deps: DashboardLifecycleDeps) {}

  /**
   * Verify epoch ownership immediately before a Discord call or a
   * state write (P1-19, R2-001.4). A mismatch marks the instance lost
   * (terminal) and throws — the caller must not make the call or
   * write.
   */
  private verifyEpoch(): void {
    if (!this.deps.lock.verifyOwnership()) {
      throw new LockLostError('Instance lock ownership lost before a dashboard operation.', {
        epoch: this.deps.lock.ownershipEpoch ?? null,
      });
    }
  }

  /** A LockLostError must never be swallowed into a needs-review
   * outcome — it is the terminal loss signal (P1-R13/R14). Call first
   * in every gateway catch. */
  private rethrowIfLockLost(error: unknown): void {
    if (error instanceof LockLostError) throw error;
  }

  /**
   * Service-layer authorization for the mutating lifecycle
   * operations (changeChannel, rebuild), mirroring the schedule
   * service's runtime actor validation (P1-28): a missing, null, or
   * malformed actor (no string id, no recognised tier) is denied,
   * never dereferenced. The denial is audited privacy-safely.
   */
  private requireModerator(actor: unknown, operation: string): asserts actor is DashboardActor {
    const hasId =
      typeof actor === 'object' && actor !== null && 'id' in actor && typeof actor.id === 'string';
    const actorId = hasId ? (actor as { id: string }).id : 'unknown';
    const tier =
      typeof actor === 'object' && actor !== null && 'tier' in actor ? actor.tier : undefined;
    if (hasId && (tier === 'owner' || tier === 'moderator')) return;
    this.deps.audit.record({
      actorId,
      action: 'dashboard.denied',
      detail: { operation, at: new Date(this.deps.clock.now()).toISOString() },
    });
    this.deps.logger.warn({ actorId, operation }, 'dashboard operation denied: insufficient tier');
    throw new NotAuthorizedError('Dashboard commands require a moderator or the owner.');
  }

  /**
   * Build a needs-review outcome and audit + log it (actor 'system').
   * `detail` is audit-safe by construction — callers pass reason
   * codes and IDs, never raw error messages or secret values.
   */
  private needsReview(reason: string, detail: Record<string, unknown> = {}): EnsureResult {
    const at = new Date(this.deps.clock.now()).toISOString();
    this.deps.audit.record({
      actorId: 'system',
      action: 'dashboard.needs_review',
      detail: { reason, at, ...detail },
    });
    this.deps.logger.warn({ reason, ...detail }, 'dashboard needs review');
    return { outcome: 'needs-review', reason };
  }

  /** Same audit + log as needsReview, for the channel-change result shape. */
  private needsReviewChange(
    reason: string,
    detail: Record<string, unknown> = {},
  ): ChangeChannelResult {
    this.needsReview(reason, detail);
    return { outcome: 'needs-review', reason };
  }

  /**
   * Tombstone publish gate (Slice 5, P1-24/F-5): re-checked
   * immediately before every Discord publish, next to the epoch
   * verification. Returns null when publishing may proceed, or a
   * needs-review result when the gate is closed. The dispatcher
   * gates at cycle entry too, but the gate can close mid-cycle (a
   * restore marker appearing, the tombstone file going corrupt) —
   * the lifecycle check is the last line of defence, and it runs
   * after the payload is built (the render is pure; only the
   * Discord call is gated).
   */
  private tombstoneGate(): EnsureResult | null {
    if (this.deps.tombstones.canPublish()) return null;
    return this.needsReview('tombstone-gate');
  }

  /**
   * Delete one dashboard message by channel + message id (Slice 5,
   * guild purge). Returns true when deleted or already gone
   * (10008 — authoritative absence is a deletion for this
   * purpose); false on any other Discord error, so the purge can
   * report the orphan for manual deletion instead of failing the
   * whole purge over one message. Never throws for a Discord error.
   */
  async deleteMessageById(channelId: string, messageId: string): Promise<boolean> {
    this.verifyEpoch();
    try {
      await this.deps.gateway.deleteMessage(channelId, messageId);
      return true;
    } catch (error) {
      this.rethrowIfLockLost(error);
      if (isUnknownMessage(error)) return true;
      this.deps.logger.warn(
        { error: describeDiscordError(error), channelId },
        'dashboard message delete failed during guild purge',
      );
      return false;
    }
  }

  /**
   * Public-boundary completion (P1-R14): attach the render
   * diagnostics when the render had any, and verify epoch ownership
   * one final time after the last awaited call — a loss detected
   * here is terminal (throw), not a parked job. The stored hash is
   * still written on every edit/create as the durable record of what
   * was last rendered; the no-op decision itself compares the LIVE
   * message's hash (P1-R13), not the stored one.
   */
  private complete(result: EnsureResult, built: BuiltDashboardPayload): EnsureResult {
    this.verifyEpoch();
    if (built.diagnostics.length === 0) return result;
    return { ...result, diagnostics: built.diagnostics };
  }

  private completeChange(result: ChangeChannelResult): ChangeChannelResult {
    // Terminal loss check after the last call (P1-R14): a loss
    // detected here is terminal (throw), not a parked result.
    this.verifyEpoch();
    return result;
  }

  /**
   * Read the configured dashboard channel. A missing or blank setting
   * is `not-configured`; a value that is not a Discord snowflake is
   * `invalid-channel-id` (fail closed — never guess a channel).
   */
  private configuredChannelId():
    | { ok: true; channelId: string }
    | { ok: false; reason: 'not-configured' | 'invalid-channel-id' } {
    const stored = this.deps.settings.get('dashboard_channel_id');
    if (stored === undefined || stored === '') return { ok: false, reason: 'not-configured' };
    if (!CHANNEL_ID_PATTERN.test(stored)) return { ok: false, reason: 'invalid-channel-id' };
    return { ok: true, channelId: stored };
  }

  /** Assemble the render input from current DB state (Slice 2
   * handoff): settings, schedule, reconciled Twitch state, and clock. */
  private renderInput(now: number): DashboardRenderInput {
    const timezone = this.deps.schedule.getTimezone();
    const window = upcomingWindowUtcMs(timezone, now);
    return {
      brandingName: this.deps.settings.get('branding_name') ?? null,
      brandingColor: this.deps.settings.get('branding_color') ?? null,
      brandingFooterText: this.deps.settings.get('branding_footer_text') ?? null,
      weeklyFocusText: this.deps.settings.get('weekly_focus_text') ?? null,
      timezone,
      nowUtcMs: now,
      instances: this.deps.schedule.listUpcoming(window.fromUtcMs, window.toUtcMs),
      showSupportSlot: this.deps.settings.get('dashboard_show_support_slot') === 'true',
      twitchUrl: this.deps.settings.get('twitch_channel_url') ?? null,
      vodUrl: null,
      live: this.deps.live?.() ?? null,
    };
  }

  /** Epoch-fenced state write (P1-R14): verify ownership immediately
   * before the write, so a process that lost ownership during an
   * awaited call cannot persist a message ID it no longer owns. */
  private persistState(update: {
    channelId?: string;
    messageId?: string;
    lastPayloadHash?: string;
    lastRenderedAt?: number;
  }): void {
    this.verifyEpoch();
    this.deps.dashboardState.upsert(this.deps.guildId, update);
  }

  /** Epoch-fenced identity clear (rebuild, P1-R14). */
  private clearStoredMessage(): void {
    this.verifyEpoch();
    this.deps.dashboardState.clearMessage(this.deps.guildId);
  }

  /** Durable review gate (P1-R12): true while a blocking needs_review
   * dashboard-edit job exists. Automatic cycles must not create while
   * it is engaged; only an explicit admin operation resolves it. */
  private reviewGateBlocks(): boolean {
    return this.deps.outbox
      .listNeedsReviewDashboardEdits()
      .some((job) => job.parkedReason === null || !REVIEW_GATE_NON_BLOCKING.has(job.parkedReason));
  }

  /** Resolve the gate after an explicit admin operation completed
   * (P1-R12): the admin's rebuild or channel change is the resolution,
   * so stale needs_review jobs are superseded — rows preserved, never
   * deleted. Automatic cycles never call this. */
  private resolveReviewGate(): void {
    const cleared = this.deps.outbox.resolveNeedsReviewDashboardEdits(this.deps.clock.now());
    if (cleared > 0) {
      this.deps.logger.info({ cleared }, 'dashboard review gate resolved by admin operation');
    }
  }

  /**
   * Record durable operation intent (P1-R10/R12/R13 follow-up): a
   * review barrier persisted BEFORE an ambiguous or destructive
   * external call, so a crash before any park — or a failure on a
   * path that has no job to park (tick, startup reattach, admin) —
   * still leaves a gate that blocks automatic creates. The barrier
   * is a needs_review dashboard-edit job, so the existing review
   * gate reads it with no schema change.
   */
  private recordBarrier(reason: string): void {
    this.deps.outbox.recordReviewBarrier(this.deps.guildId, reason, this.deps.clock.now());
  }

  /**
   * Clear create-intent gates once their outcome is VERIFIED
   * resolved (P1-R10/R12/R13 follow-up): a create that succeeded, a
   * single-candidate adopt, or a verified no-op all prove the live
   * dashboard is the intended one, so the create barrier, a park
   * after an ambiguous create, and a park recorded when a cycle was
   * blocked by the gate are all stale. Reasons unrelated to the
   * create intent (a failed deletion, an identity mismatch) are
   * untouched — only an admin operation resolves those.
   */
  private clearCreateIntentGates(): void {
    const cleared = this.deps.outbox.clearNeedsReviewByReasons(
      [...CREATE_INTENT_REASONS],
      this.deps.clock.now(),
    );
    if (cleared > 0) {
      this.deps.logger.info(
        { cleared },
        'dashboard create-intent gates cleared by verified resolution',
      );
    }
  }

  /** Record a self-healing recovery (P1-R14): a stored message that
   * vanished, or a crash-created message that was adopted, is logged
   * and audited — silently recreating a dashboard is not acceptable. */
  private auditSelfHealed(detail: Record<string, unknown>): void {
    this.deps.audit.record({
      actorId: 'system',
      action: 'dashboard.self_healed',
      detail: { at: new Date(this.deps.clock.now()).toISOString(), ...detail },
    });
    this.deps.logger.info(detail, 'dashboard self-healed');
  }

  /**
   * Resolve the bot's permissions in a channel (P1-R12/R13). The
   * gateway maps unknown channel / missing access to no-access;
   * anything else throws. Callers map a throw to 'access-check-failed'.
   */
  private async getChannelAccess(channelId: string): Promise<ChannelAccess> {
    this.verifyEpoch();
    return this.deps.gateway.checkChannelAccess(channelId);
  }

  /**
   * The search precondition (P1-R13): a channel without
   * ReadMessageHistory returns empty history, so an empty search
   * there proves nothing. Returns a needs-review result when the
   * channel cannot be searched, null when it can.
   */
  private async assertSearchable(channelId: string): Promise<EnsureResult | null> {
    let access: ChannelAccess;
    try {
      access = await this.getChannelAccess(channelId);
    } catch (error) {
      this.rethrowIfLockLost(error);
      return this.needsReview('access-check-failed', { error: describeDiscordError(error) });
    }
    if (!access.canReadHistory) return this.needsReview('cannot-read-history');
    return null;
  }

  // ---- Core cycle ----

  private refreshLivePayload(render: BuiltDashboardPayload, now: number): void {
    // The cycle owns this object. Keep its diagnostics, comparison hash, and
    // outgoing body together even if a network lookup interrupted the render.
    if (this.deps.live !== undefined)
      Object.assign(render, buildDashboardPayload(this.renderInput(now)));
  }

  /**
   * One render cycle: bring the live dashboard message in line with
   * current DB state. Used by the dispatcher for jobs and by the
   * periodic tick (no job), and by startup reattach (P1-18). Returns
   * the outcome; the dispatcher maps it onto the job.
   *
   * `adminRetry` marks an explicit admin operation (rebuild / channel
   * change): it bypasses the review gate (P1-R12) — the admin's own
   * procedure already confirmed deletion/absence, and the admin is
   * the resolution. Automatic cycles never set it.
   */
  async ensureDashboard(opts: { adminRetry?: boolean | undefined } = {}): Promise<EnsureResult> {
    const configured = this.configuredChannelId();
    if (!configured.ok) {
      if (configured.reason === 'not-configured') return { outcome: 'not-configured' };
      return this.needsReview('invalid-channel-id');
    }
    this.verifyEpoch();
    const now = this.deps.clock.now();
    const built = buildDashboardPayload(this.renderInput(now));
    const state = this.deps.dashboardState.get(this.deps.guildId);
    let result: EnsureResult;
    if (state?.message_id !== null && state?.message_id !== undefined) {
      result = await this.reattachToStored(
        configured.channelId,
        state.message_id,
        state.channel_id,
        built,
        now,
        opts,
      );
    } else {
      result = await this.recoverAndCreate(configured.channelId, built, now, opts);
    }
    return this.complete(result, built);
  }

  /** Startup reattach (P1-18): the same cycle, with no job — the
   * stored message is re-used, never re-posted. Runs through the
   * dispatcher's serialized boundary (P1-R10), not directly. */
  async reattach(): Promise<EnsureResult> {
    return this.ensureDashboard();
  }

  /**
   * Reattach to the stored dashboard message: fetch it, validate its
   * identity, and either no-op (live hash matches), edit it in place,
   * or recover when it is gone (authoritative absence) or in the
   * wrong channel. `adminRetry` is threaded through to recovery so
   * an admin operation's own barrier does not block its own create.
   */
  private async reattachToStored(
    configuredChannelId: string,
    storedMessageId: string,
    storedChannelId: string | null,
    built: BuiltDashboardPayload,
    now: number,
    opts: { adminRetry?: boolean | undefined; nonceDiscriminator?: string | undefined },
  ): Promise<EnsureResult> {
    let stored: ApiMessageShape | null;
    try {
      stored = await this.deps.gateway.fetchMessage(
        storedChannelId ?? configuredChannelId,
        storedMessageId,
      );
    } catch (error) {
      this.rethrowIfLockLost(error);
      return this.needsReview('fetch-failed', { error: describeDiscordError(error) });
    }
    this.refreshLivePayload(built, now);
    if (stored === null) {
      // Authoritative absence (10008 on fetch) — recover in the
      // configured channel. The recreation is self-healing, so it is
      // audited, not silent (P1-R14).
      this.auditSelfHealed({ action: 'stored-message-gone', messageId: storedMessageId });
      return this.recoverAndCreate(configuredChannelId, built, now, {
        ...opts,
        nonceDiscriminator: `missing:${storedMessageId}`,
      });
    }
    // P1-R12: validate identity BEFORE touching the message — a
    // stored ID pointing at a stranger's message is never edited.
    if (!isDashboardMessage(stored, this.deps.gateway.botUserId, stored.channel_id)) {
      return this.needsReview('identity-mismatch', { messageId: stored.id });
    }
    if (stored.channel_id !== configuredChannelId) {
      // P1-32 wrong-channel: the stored message is NOT missing. Keep
      // operating on it in its actual channel, retain the stored
      // identity (dashboard_state unchanged), and park needs_review.
      return this.editInPlace({
        actualChannelId: stored.channel_id,
        recoveryChannelId: configuredChannelId,
        messageId: stored.id,
        built,
        now,
        wrongChannel: true,
        adminRetry: opts.adminRetry,
      });
    }
    // P1-R13: compare the LIVE message's payload hash against the
    // intended one — not the stored hash. If they match, the last
    // (possibly ambiguous) edit DID apply: no-op, no blind retry. If
    // they differ, the edit genuinely did not land. A match also
    // VERIFIES any outstanding create intent resolved (P1-R10/R12/
    // R13 follow-up): the live dashboard is the intended one, so
    // create barriers and create-failed/review-gate parks are stale.
    const fetchedHash = hashFetchedDashboard(stored);
    if (fetchedHash !== null && fetchedHash === built.hash) {
      this.clearCreateIntentGates();
      return { outcome: 'delivered', action: 'no-op', messageId: stored.id };
    }
    return this.editInPlace({
      actualChannelId: configuredChannelId,
      recoveryChannelId: configuredChannelId,
      messageId: stored.id,
      built,
      now,
      wrongChannel: false,
      adminRetry: opts.adminRetry,
    });
  }

  /**
   * Edit a known dashboard message in place. On 10008 the message
   * vanished between fetch and edit — recover in the configured
   * channel instead of guessing. Any other failure is ambiguous:
   * park needs-review, never blindly retry (the next cycle compares
   * the live hash to decide whether the edit applied).
   */
  private async editInPlace(args: {
    actualChannelId: string;
    recoveryChannelId: string;
    messageId: string;
    built: BuiltDashboardPayload;
    now: number;
    wrongChannel: boolean;
    adminRetry?: boolean | undefined;
  }): Promise<EnsureResult> {
    this.verifyEpoch();
    const gate = this.tombstoneGate();
    if (gate !== null) return gate;
    try {
      await this.deps.gateway.editMessage(args.actualChannelId, args.messageId, args.built.message);
    } catch (error) {
      this.rethrowIfLockLost(error);
      if (isUnknownMessage(error)) {
        // Authoritative absence discovered by the edit — recover in
        // the configured channel (P1-22).
        return this.recoverAndCreate(args.recoveryChannelId, args.built, args.now, {
          adminRetry: args.adminRetry,
          nonceDiscriminator: `missing:${args.messageId}`,
        });
      }
      // Ambiguous outcome (P1-23): never blindly retry.
      return this.needsReview('edit-ambiguous', { error: describeDiscordError(error) });
    }
    if (args.wrongChannel) {
      // Retain the stored identity: only the hash and timestamp move.
      this.persistState({ lastPayloadHash: args.built.hash, lastRenderedAt: args.now });
      return this.needsReview('wrong-channel', {
        action: 'edited',
        messageId: args.messageId,
        actualChannelId: args.actualChannelId,
      });
    }
    this.persistState({
      channelId: args.actualChannelId,
      messageId: args.messageId,
      lastPayloadHash: args.built.hash,
      lastRenderedAt: args.now,
    });
    return { outcome: 'delivered', action: 'edited', messageId: args.messageId };
  }

  /**
   * Bounded crash-create recovery (P1-21, D-P1-10): search the
   * dashboard channel for a bot-authored dashboard message before
   * creating anything. Zero → create; exactly one → adopt (with one
   * reconciling edit only when the live payload differs); more than
   * one → adopt the newest + park needs_review. A failed or
   * incomplete search parks needs_review and creates nothing. This is
   * NOT Phase 2 reconciliation (one channel, one message shape).
   */
  private async recoverAndCreate(
    channelId: string,
    built: BuiltDashboardPayload,
    now: number,
    opts: { adminRetry?: boolean | undefined; nonceDiscriminator?: string | undefined },
  ): Promise<EnsureResult> {
    this.verifyEpoch();
    const searchable = await this.assertSearchable(channelId);
    if (searchable !== null) return searchable;
    let search: ChannelSearchResult;
    try {
      search = await this.deps.gateway.searchChannel(channelId, {
        isAlive: () => this.deps.lock.verifyOwnership(),
      });
    } catch (error) {
      this.rethrowIfLockLost(error);
      return this.needsReview('search-failed', { error: describeDiscordError(error) });
    }
    if (!search.complete) {
      return this.needsReview('search-incomplete');
    }
    this.refreshLivePayload(built, now);
    const candidates = sortCandidatesNewestFirst(
      search.messages.filter((m) => isDashboardMessage(m, this.deps.gateway.botUserId, channelId)),
    );
    if (candidates.length === 0) {
      // P1-R12 review gate: while a blocking needs_review job exists,
      // automatic cycles never create. Admin retries bypass it.
      if (opts.adminRetry !== true && this.reviewGateBlocks()) {
        return this.needsReview('review-gate');
      }
      return this.createFresh(channelId, built, now, opts.nonceDiscriminator);
    }
    const newest = candidates[0];
    if (newest === undefined) {
      return this.needsReview('search-incomplete');
    }
    // Adopt the newest. If the live payload already matches the
    // intended one, no reconciling edit is needed (P1-04/P1-R13) —
    // the crash-created message already IS the current dashboard.
    // The adopt records the identity and hash, but NOT a new
    // lastRenderedAt (P1-R25): no edit happened, so the "last
    // successful dashboard edit" timestamp must not advance — the
    // stored value is kept (upsert COALESCE), which may be null when
    // the message was created before a crash and never recorded.
    const fetchedHash = hashFetchedDashboard(newest);
    if (fetchedHash !== null && fetchedHash === built.hash) {
      this.persistState({
        channelId,
        messageId: newest.id,
        lastPayloadHash: built.hash,
      });
      this.auditSelfHealed({
        action: 'adopted',
        messageId: newest.id,
        candidates: candidates.length,
      });
      if (candidates.length > 1) {
        return this.needsReview('multiple-candidates', {
          action: 'adopted',
          messageId: newest.id,
          candidates: candidates.length,
        });
      }
      // Single-candidate adopt VERIFIES the create intent resolved
      // (P1-R10/R12/R13 follow-up): the crash-created message is the
      // current dashboard, so create-intent gates are stale.
      this.clearCreateIntentGates();
      return { outcome: 'delivered', action: 'adopted', messageId: newest.id };
    }
    this.verifyEpoch();
    const gate = this.tombstoneGate();
    if (gate !== null) return gate;
    try {
      await this.deps.gateway.editMessage(channelId, newest.id, built.message);
    } catch (error) {
      this.rethrowIfLockLost(error);
      if (isUnknownMessage(error)) {
        // The adopted message vanished between search and edit — do
        // not guess; park and let the next cycle re-run recovery.
        return this.needsReview('adopted-message-gone');
      }
      return this.needsReview('edit-ambiguous', { error: describeDiscordError(error) });
    }
    this.persistState({
      channelId,
      messageId: newest.id,
      lastPayloadHash: built.hash,
      lastRenderedAt: now,
    });
    this.auditSelfHealed({
      action: 'adopted',
      messageId: newest.id,
      candidates: candidates.length,
    });
    if (candidates.length > 1) {
      return this.needsReview('multiple-candidates', {
        action: 'adopted',
        messageId: newest.id,
        candidates: candidates.length,
      });
    }
    // Single-candidate adopt after a reconciling edit: same verified
    // resolution as the hash-match adopt above.
    this.clearCreateIntentGates();
    return { outcome: 'delivered', action: 'adopted', messageId: newest.id };
  }

  /**
   * Post a fresh dashboard message. The create barrier is recorded
   * BEFORE the send (see `recordBarrier`), and a deterministic nonce
   * with `enforce_nonce` is attached — so a retried send returns the
   * original message instead of posting twice. A failed send parks
   * needs-review; the next cycle's recovery search adopts the message
   * if it actually landed.
   */
  private async createFresh(
    channelId: string,
    built: BuiltDashboardPayload,
    now: number,
    nonceDiscriminator?: string,
  ): Promise<EnsureResult> {
    this.verifyEpoch();
    this.refreshLivePayload(built, now);
    // Tombstone gate BEFORE the create barrier is recorded: a
    // refused create must not leave a barrier behind (there is no
    // uncertain state — nothing was sent).
    const gate = this.tombstoneGate();
    if (gate !== null) return gate;
    // P1-R10/R12/R13 follow-up: record the intent BEFORE the
    // ambiguous call. If the send fails ambiguously — or the process
    // dies before anything parks a job — the barrier still blocks
    // automatic creates until the outcome is verified or an admin
    // resolves it. A nonce is not a substitute: it changes with the
    // payload and expires within minutes.
    this.recordBarrier(CREATE_BARRIER_REASON);
    let sent: { id: string; channelId: string };
    try {
      // P1-R13: deterministic per-(channel, payload) nonce with
      // enforce_nonce — a retried send returns the original message
      // instead of creating a duplicate.
      sent = await this.deps.gateway.sendMessage(channelId, {
        ...built.message,
        nonce: createDashboardNonce(channelId, built.hash, nonceDiscriminator),
      });
    } catch (error) {
      this.rethrowIfLockLost(error);
      // Ambiguous: the send may have been accepted. Do not retry
      // blindly — the next cycle's recovery search will adopt the
      // message if it exists (P1-21). The barrier recorded above
      // stays: the outcome is unverified until an adopt, a verified
      // no-op, or an admin operation resolves it.
      return this.needsReview('create-failed', { error: describeDiscordError(error) });
    }
    this.persistState({
      channelId: sent.channelId,
      messageId: sent.id,
      lastPayloadHash: built.hash,
      lastRenderedAt: now,
    });
    // The create succeeded and the state is persisted: verified
    // resolution — clear create-intent gates (including the barrier
    // this call recorded).
    this.clearCreateIntentGates();
    return { outcome: 'delivered', action: 'created', messageId: sent.id };
  }

  // ---- Channel change (P1-22, P1-R12) ----

  /**
   * Move the dashboard to another channel. Replacement requires
   * CONFIRMED deletion of the old message or authoritative absence
   * before anything is created (P1-22). A failed or ambiguous
   * deletion parks needs_review WITHOUT creating and leaves the
   * channel setting unchanged — the old dashboard stays active.
   *
   * P1-R12 additions: the destination's permissions are verified
   * BEFORE anything is deleted (a move into a channel the bot cannot
   * use would strand the dashboard); when no stored message ID
   * exists, the OLD configured channel is searched first — a
   * crash-after-create-before-persist leaves a dashboard there, and
   * moving without checking it would duplicate across channels; a
   * fetched old message is identity-validated before deletion. And
   * when a stored ID does exist, the old channel is searched for
   * ADDITIONAL dashboard copies BEFORE the stored message is
   * deleted (D-P1-14): recovery adopts the newest copy and never
   * deletes the rest, so extras can accumulate beside the stored
   * message — leaving them behind would keep stale dashboards
   * live in the abandoned channel. Searching first means a known
   * incomplete or failed search never costs the active dashboard.
   * Every extra is deleted with a confirmed deletion, same as the
   * stored message.
   *
   * Order note: the setting is updated BEFORE the create, not after.
   * If the create then fails, the setting already points at the new
   * channel and the stored message is gone, so the next cycle would
   * recover into the new channel — but the `change-channel-delete-
   * in-progress` barrier blocks automatic creates until an admin
   * rebuilds (P1-R19, D-P1-27). That is deliberate: an automatic
   * create after a failed destination create could duplicate the
   * dashboard if the failed send actually landed beyond the
   * recovery search's view. The setting write is epoch-fenced
   * (P1-R14): verifyEpoch runs immediately before it, with no await
   * in between. The setting update and the state write are
   * deliberately not one transaction: the Discord create sits
   * between them, and a failed local transaction after a successful
   * create is the stranding case this order avoids.
   */
  async changeChannel(newChannelId: string, actor: unknown): Promise<ChangeChannelResult> {
    this.requireModerator(actor, 'dashboard.channel.change');
    if (!CHANNEL_ID_PATTERN.test(newChannelId)) {
      throw new ValidationError('Channel ID must be a Discord snowflake (digits).');
    }
    const configured = this.configuredChannelId();
    if (configured.ok && configured.channelId === newChannelId) {
      const state = this.deps.dashboardState.get(this.deps.guildId);
      if (state?.message_id !== null && state?.message_id !== undefined) {
        return { outcome: 'no-op', messageId: state.message_id };
      }
      const result = await this.ensureDashboard({ adminRetry: true });
      const diagnostics =
        result.diagnostics !== undefined ? { diagnostics: result.diagnostics } : {};
      if (result.outcome === 'delivered' && result.messageId !== undefined) {
        this.resolveReviewGate();
        return this.completeChange({
          outcome: 'changed',
          messageId: result.messageId,
          ...diagnostics,
        });
      }
      return this.completeChange({
        outcome: 'needs-review',
        reason: result.reason ?? result.outcome,
        ...diagnostics,
      });
    }
    // Destination first: never delete the old dashboard for a channel
    // the bot cannot use (P1-R12).
    const destination = await this.destinationUsable(newChannelId);
    if (destination !== null) {
      this.verifyEpoch();
      return destination;
    }
    this.verifyEpoch();
    // P1-R10/R12/R13 follow-up: record the intent BEFORE any
    // deletion. If a deletion fails ambiguously — or the process dies
    // before the failure is parked — the barrier still blocks
    // automatic creates until an admin operation resolves it.
    this.recordBarrier(CHANGE_CHANNEL_BARRIER_REASON);
    const state = this.deps.dashboardState.get(this.deps.guildId);
    if (state?.message_id !== null && state?.message_id !== undefined) {
      const oldChannelId = state.channel_id ?? (configured.ok ? configured.channelId : undefined);
      if (oldChannelId !== undefined) {
        // D-P1-14: the complete old-channel search finishes BEFORE
        // the first deletion. If the search is incomplete or fails,
        // the active dashboard must not already be gone — nothing
        // is deleted and the setting stays put.
        const found = await this.findExtraCopies(oldChannelId, state.message_id);
        if (!('copies' in found)) {
          this.verifyEpoch();
          return found;
        }
        const deleted = await this.deleteStoredMessage(oldChannelId, state.message_id);
        if (deleted !== null) {
          this.verifyEpoch();
          return deleted;
        }
        // Additional copies left by an earlier duplicate create
        // (adopted but never cleaned — recovery adopts the newest and
        // parks, it never deletes the rest) must not survive the
        // move: delete every copy the search found, each deletion
        // confirmed, before the setting moves. A failure here fails
        // closed with the setting unchanged, exactly like a failed
        // stored deletion.
        const extras = await this.deleteCopies(oldChannelId, found.copies);
        if (extras !== null) {
          this.verifyEpoch();
          return extras;
        }
      }
    } else if (configured.ok) {
      // No stored ID: the old channel may still hold a dashboard
      // from a crash after create but before the ID was persisted
      // (P1-R12). Search it and confirm absence/deletion before the
      // setting moves.
      const cleared = await this.clearOldChannel(configured.channelId);
      if (cleared !== null) {
        this.verifyEpoch();
        return cleared;
      }
    }
    // The old message is confirmed deleted or authoritatively absent.
    // (The moderator check above already narrowed the actor.)
    this.verifyEpoch();
    this.deps.settings.set('dashboard_channel_id', newChannelId, actor);
    const result = await this.ensureDashboard({ adminRetry: true });
    const diagnostics = result.diagnostics !== undefined ? { diagnostics: result.diagnostics } : {};
    if (result.outcome === 'delivered' && result.messageId !== undefined) {
      this.resolveReviewGate();
      return this.completeChange({
        outcome: 'changed',
        messageId: result.messageId,
        ...diagnostics,
      });
    }
    // P1-R19 — partial move: the setting committed and the old
    // dashboard is gone, but the destination create failed. The
    // result says so (`partialMove`), the barrier recorded above
    // stays engaged (only a rebuild resolves it), and the next
    // cycle recovers into the new channel once an admin rebuilds —
    // a refresh cannot finish it, because the barrier blocks
    // automatic creates (D-P1-27). Never report this as "the setting
    // was not changed": it was.
    return this.completeChange({
      outcome: 'needs-review',
      reason: result.reason ?? result.outcome,
      partialMove: true,
      ...diagnostics,
    });
  }

  /**
   * Verify the destination channel is usable before a destructive
   * move (P1-R12): the bot must be able to view it, read its history
   * (recovery depends on it), and send in it. Returns a
   * needs-review result when it cannot, null when it can.
   */
  private async destinationUsable(newChannelId: string): Promise<ChangeChannelResult | null> {
    let access: ChannelAccess;
    try {
      access = await this.getChannelAccess(newChannelId);
    } catch (error) {
      this.rethrowIfLockLost(error);
      return this.needsReviewChange('access-check-failed', {
        error: describeDiscordError(error),
      });
    }
    if (!access.canView || !access.canReadHistory || !access.canSend) {
      return this.needsReviewChange('destination-unavailable');
    }
    return null;
  }

  /**
   * Delete the stored message after fetching and identity-validating
   * it (P1-R12). Returns a needs-review result when the move must
   * stop (fetch failed, identity mismatch, deletion failed), null
   * when the old message is confirmed deleted or authoritatively
   * absent and the move may proceed.
   */
  private async deleteStoredMessage(
    oldChannelId: string,
    storedMessageId: string,
  ): Promise<ChangeChannelResult | null> {
    let old: ApiMessageShape | null;
    try {
      old = await this.deps.gateway.fetchMessage(oldChannelId, storedMessageId);
    } catch (error) {
      this.rethrowIfLockLost(error);
      return this.needsReviewChange('fetch-failed', { error: describeDiscordError(error) });
    }
    if (old !== null) {
      if (!isDashboardMessage(old, this.deps.gateway.botUserId, old.channel_id)) {
        return this.needsReviewChange('identity-mismatch', { messageId: old.id });
      }
      this.verifyEpoch();
      try {
        await this.deps.gateway.deleteMessage(old.channel_id, old.id);
      } catch (error) {
        this.rethrowIfLockLost(error);
        if (!isUnknownMessage(error)) {
          // Deletion failed: fail closed — setting unchanged, the
          // old dashboard stays active (P1-22).
          return this.needsReviewChange('delete-failed', {
            error: describeDiscordError(error),
          });
        }
        // 10008 on delete is confirmed absence — proceed.
      }
    }
    // old === null: authoritative absence (10008 on fetch) — proceed.
    return null;
  }

  /**
   * Search the OLD configured channel for a dashboard left by a
   * crash after create but before the ID was persisted (P1-R12),
   * and delete every dashboard-shaped message found there — each
   * deletion confirmed — before the setting moves.
   *
   * A previous version failed closed on more than one candidate.
   * That left the move permanently blocked with no in-bot
   * resolution: every retry hit the same wall, and the only fix was
   * a human deleting the extras in Discord. The copies are stale
   * by definition once the dashboard moves away (the stored message
   * is gone or was never persisted), so deleting each one with a
   * confirmed deletion is the resolution, not a relaxation:
   * genuinely ambiguous cases — an incomplete or failed search, or
   * a deletion that fails ambiguously — still fail closed with the
   * setting unchanged.
   */
  private async clearOldChannel(oldChannelId: string): Promise<ChangeChannelResult | null> {
    return this.deleteExtraCopies(oldChannelId);
  }

  /**
   * Search a channel for additional bot-authored dashboard-shaped
   * messages, except `excludeMessageId` (the stored message, still
   * live at search time). Returns the candidates newest-first, or a
   * needs-review result when the channel cannot be searched
   * completely. Nothing is deleted by this method — callers delete
   * from the returned list only after the search has completed, so
   * a known incomplete or failed search never costs the active
   * dashboard (D-P1-14).
   */
  private async findExtraCopies(
    channelId: string,
    excludeMessageId?: string,
  ): Promise<{ copies: ApiMessageShape[] } | ChangeChannelResult> {
    const searchable = await this.assertSearchable(channelId);
    if (searchable !== null) {
      return { outcome: 'needs-review', reason: searchable.reason ?? 'cannot-read-history' };
    }
    let search: ChannelSearchResult;
    try {
      search = await this.deps.gateway.searchChannel(channelId, {
        isAlive: () => this.deps.lock.verifyOwnership(),
      });
    } catch (error) {
      this.rethrowIfLockLost(error);
      return this.needsReviewChange('search-failed', { error: describeDiscordError(error) });
    }
    if (!search.complete) {
      return this.needsReviewChange('search-incomplete');
    }
    return {
      copies: sortCandidatesNewestFirst(
        search.messages.filter(
          (m) =>
            m.id !== excludeMessageId &&
            isDashboardMessage(m, this.deps.gateway.botUserId, channelId),
        ),
      ),
    };
  }

  /**
   * Delete the given dashboard copies, each deletion confirmed
   * (10008 = already gone). Returns a needs-review result when a
   * deletion fails ambiguously, null when all are confirmed gone.
   * Copies already deleted stay deleted; a partial failure is
   * cleaned up by the next admin retry.
   */
  private async deleteCopies(
    channelId: string,
    copies: ApiMessageShape[],
  ): Promise<ChangeChannelResult | null> {
    for (const copy of copies) {
      this.verifyEpoch();
      try {
        await this.deps.gateway.deleteMessage(channelId, copy.id);
      } catch (error) {
        this.rethrowIfLockLost(error);
        if (isUnknownMessage(error)) continue; // already gone — confirmed absence
        return this.needsReviewChange('delete-failed', {
          error: describeDiscordError(error),
          messageId: copy.id,
        });
      }
    }
    return null;
  }

  /**
   * Delete every bot-authored dashboard-shaped message in a channel
   * except `excludeMessageId`, each deletion confirmed — the
   * find-then-delete pair above, for the no-stored-ID path, where
   * there is no live stored message for the search to protect.
   * This is the same pattern as rebuild's extras cleanup (P1-32),
   * applied to the channel the dashboard is leaving.
   */
  private async deleteExtraCopies(
    channelId: string,
    excludeMessageId?: string,
  ): Promise<ChangeChannelResult | null> {
    const found = await this.findExtraCopies(channelId, excludeMessageId);
    if (!('copies' in found)) return found;
    return this.deleteCopies(channelId, found.copies);
  }

  // ---- Rebuild (P1-32, P1-R12) ----

  /**
   * Explicit rebuild: search and identity-validate the stored message
   * AND any other bot-authored dashboard-shaped messages in the channel,
   * then create and persist a replacement BEFORE deleting the old
   * copies. A failed/ambiguous create leaves every existing dashboard
   * intact; a cleanup failure leaves the confirmed replacement active
   * and parks needs_review for an explicit admin retry. Every cleanup
   * location is durably recorded before creation so a restart or
   * later-channel retry cannot lose a superseded copy. Only this
   * operation deletes on a search result (P1-32); recovery never
   * auto-deletes on a guess.
   *
   * Rebuild creates use a nonce scoped to the pre-existing message set.
   * This prevents Discord's enforce_nonce deduplication from returning
   * the just-deleted message when an intentional rebuild reuses the
   * same channel and payload. The stored message is fetched and
   * identity-validated before any cleanup (P1-R12).
   */
  async rebuild(actor: unknown): Promise<EnsureResult> {
    this.requireModerator(actor, 'dashboard.rebuild');
    const configured = this.configuredChannelId();
    if (!configured.ok) {
      if (configured.reason === 'not-configured') return { outcome: 'not-configured' };
      return this.needsReview('invalid-channel-id');
    }
    const now = this.deps.clock.now();
    const built = buildDashboardPayload(this.renderInput(now));
    const destination = await this.destinationUsable(configured.channelId);
    if (destination !== null) {
      return this.complete(
        {
          outcome: 'needs-review',
          reason: destination.reason ?? 'destination-unavailable',
        },
        built,
      );
    }
    this.verifyEpoch();
    const searchable = await this.assertSearchable(configured.channelId);
    if (searchable !== null) return this.complete(searchable, built);
    let search: ChannelSearchResult;
    try {
      search = await this.deps.gateway.searchChannel(configured.channelId, {
        isAlive: () => this.deps.lock.verifyOwnership(),
      });
    } catch (error) {
      this.rethrowIfLockLost(error);
      return this.complete(
        this.needsReview('search-failed', { error: describeDiscordError(error) }),
        built,
      );
    }
    if (!search.complete) {
      return this.complete(this.needsReview('search-incomplete'), built);
    }
    const state = this.deps.dashboardState.get(this.deps.guildId);
    const toDelete = new Map<string, { channelId: string; id: string }>();
    const targetKey = (channelId: string, messageId: string): string => `${channelId}:${messageId}`;
    const validatedTargets = new Set<string>();
    if (state?.message_id !== null && state?.message_id !== undefined) {
      // Fetch + validate the stored message before deleting it
      // (P1-R12): a stored ID pointing at a stranger's message is
      // never deleted.
      let stored: ApiMessageShape | null;
      try {
        stored = await this.deps.gateway.fetchMessage(
          state.channel_id ?? configured.channelId,
          state.message_id,
        );
      } catch (error) {
        this.rethrowIfLockLost(error);
        return this.complete(
          this.needsReview('fetch-failed', { error: describeDiscordError(error) }),
          built,
        );
      }
      if (stored !== null) {
        if (!isDashboardMessage(stored, this.deps.gateway.botUserId, stored.channel_id)) {
          return this.complete(
            this.needsReview('identity-mismatch', { messageId: stored.id }),
            built,
          );
        }
        const key = targetKey(stored.channel_id, stored.id);
        toDelete.set(key, { channelId: stored.channel_id, id: stored.id });
        validatedTargets.add(key);
      }
      // stored === null: already gone (10008) — nothing to delete.
    }
    for (const message of search.messages) {
      if (isDashboardMessage(message, this.deps.gateway.botUserId, configured.channelId)) {
        const key = targetKey(message.channel_id, message.id);
        toDelete.set(key, { channelId: message.channel_id, id: message.id });
        validatedTargets.add(key);
      }
    }
    let pending: DashboardCleanupLocation[];
    try {
      pending = this.deps.cleanupStore.list(this.deps.guildId);
    } catch (error) {
      this.deps.logger.error(
        { error: error instanceof Error ? error.message : 'unknown' },
        'dashboard rebuild refused because its cleanup inventory is unavailable',
      );
      return this.complete(this.needsReview('cleanup-record-failed'), built);
    }
    const previouslyPending = new Set<string>();
    for (const location of pending) {
      const key = targetKey(location.channelId, location.messageId);
      previouslyPending.add(key);
      toDelete.set(key, { channelId: location.channelId, id: location.messageId });
    }
    try {
      this.deps.cleanupStore.record(
        [...toDelete.values()].map((target) => ({
          guildId: this.deps.guildId,
          channelId: target.channelId,
          messageId: target.id,
        })),
      );
    } catch (error) {
      this.deps.logger.error(
        { error: error instanceof Error ? error.message : 'unknown' },
        'dashboard rebuild could not durably record cleanup locations',
      );
      return this.complete(this.needsReview('cleanup-record-failed'), built);
    }
    // P1-R10/R12/R13 follow-up: record the rebuild intent before the
    // replacement create and any cleanup. The durable barrier prevents
    // automatic creates until this explicit admin operation resolves.
    this.recordBarrier(REBUILD_BARRIER_REASON);
    // Create and persist the replacement BEFORE deleting any existing
    // dashboard. A failed or ambiguous create must never leave the channel
    // empty. Scope the nonce to this rebuild's pre-existing message set:
    // an intentional rebuild must not reuse the nonce of the message it
    // is replacing (Discord may deduplicate the POST and return the old
    // message instead of creating a fresh replacement).
    const rebuildNonce = `rebuild:${[...toDelete.keys()].sort().join(',') || 'empty'}`;
    const created = await this.createFresh(configured.channelId, built, now, rebuildNonce);
    if (created.outcome !== 'delivered' || created.messageId === undefined) {
      return this.complete(created, built);
    }

    // The replacement is now confirmed and its identity persisted.
    // Only now remove the older dashboard copies. If cleanup fails,
    // keep the replacement active and park review rather than losing
    // the dashboard or attempting another create automatically.
    for (const [key, target] of toDelete) {
      const location = {
        guildId: this.deps.guildId,
        channelId: target.channelId,
        messageId: target.id,
      };
      if (target.channelId === configured.channelId && target.id === created.messageId) {
        try {
          this.deps.cleanupStore.resolve(location);
        } catch (error) {
          this.deps.logger.error(
            { error: error instanceof Error ? error.message : 'unknown' },
            'dashboard rebuild could not resolve an active cleanup location',
          );
          return this.complete(this.needsReview('cleanup-record-failed'), built);
        }
        continue;
      }
      if (previouslyPending.has(key) && !validatedTargets.has(key)) {
        let prior: ApiMessageShape | null;
        try {
          prior = await this.deps.gateway.fetchMessage(target.channelId, target.id);
        } catch (error) {
          this.rethrowIfLockLost(error);
          if (isUnknownMessage(error)) {
            try {
              this.deps.cleanupStore.resolve(location);
            } catch (resolveError) {
              this.deps.logger.error(
                { error: resolveError instanceof Error ? resolveError.message : 'unknown' },
                'dashboard rebuild could not resolve an absent cleanup location',
              );
              return this.complete(this.needsReview('cleanup-record-failed'), built);
            }
            continue;
          }
          return this.complete(
            this.needsReview('fetch-failed', { error: describeDiscordError(error) }),
            built,
          );
        }
        if (prior === null) {
          try {
            this.deps.cleanupStore.resolve(location);
          } catch (error) {
            this.deps.logger.error(
              { error: error instanceof Error ? error.message : 'unknown' },
              'dashboard rebuild could not resolve an absent cleanup location',
            );
            return this.complete(this.needsReview('cleanup-record-failed'), built);
          }
          continue;
        }
        if (!isDashboardMessage(prior, this.deps.gateway.botUserId, target.channelId)) {
          return this.complete(
            this.needsReview('identity-mismatch', { messageId: target.id }),
            built,
          );
        }
      }
      this.verifyEpoch();
      try {
        await this.deps.gateway.deleteMessage(target.channelId, target.id);
      } catch (error) {
        this.rethrowIfLockLost(error);
        if (isUnknownMessage(error)) {
          try {
            this.deps.cleanupStore.resolve(location);
          } catch (resolveError) {
            this.deps.logger.error(
              { error: resolveError instanceof Error ? resolveError.message : 'unknown' },
              'dashboard rebuild could not resolve an absent cleanup location',
            );
            return this.complete(this.needsReview('cleanup-record-failed'), built);
          }
          continue;
        }
        return this.complete(
          this.needsReview('delete-failed', {
            error: describeDiscordError(error),
            messageId: target.id,
          }),
          built,
        );
      }
      try {
        this.deps.cleanupStore.resolve(location);
      } catch (error) {
        this.deps.logger.error(
          { error: error instanceof Error ? error.message : 'unknown' },
          'dashboard rebuild could not resolve a deleted cleanup location',
        );
        return this.complete(this.needsReview('cleanup-record-failed'), built);
      }
    }
    this.resolveReviewGate();
    return this.complete(created, built);
  }

  /**
   * Admin refresh (Slice 4, `/dashboard refresh`): regenerate the
   * dashboard and edit it in place when it changed. This is the
   * admin-facing equivalent of the dispatcher's tick path, but it is
   * deliberately NOT an adminRetry operation (P1-R19, D-P1-27): a
   * refresh must never bypass an unresolved ambiguous-create or
   * destructive barrier to post a fresh message. When the live
   * dashboard is verified (fetched hash matches, or a found
   * candidate is adopted) the outcome itself resolves the
   * create-intent gates; when no stored message exists, no
   * candidate is found, and a barrier is engaged, refresh reports
   * needs-review (`review-gate`) and leaves the barrier in place —
   * only rebuild or a channel change, which re-verify by searching
   * and confirming deletions, may create then. It never bypasses
   * ownership fencing: ensureDashboard verifies the epoch before
   * every Discord call. It is deliberately separate from `reattach`
   * (startup semantics): reattach recovers an unknown state after a
   * restart, while refresh is an operator's explicit "make it match
   * the database now" — without creating anything unresolved.
   */
  async refresh(actor: unknown): Promise<EnsureResult> {
    this.requireModerator(actor, 'dashboard.refresh');
    return this.ensureDashboard();
  }
}
