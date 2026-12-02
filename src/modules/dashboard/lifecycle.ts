import type { SettingsService } from '../../config/settings-service.js';
import type { ActorTier } from '../../config/settings.js';
import type { Clock } from '../../core/clock.js';
import { LockLostError, NotAuthorizedError, ValidationError } from '../../core/errors.js';
import { InstanceLock } from '../../core/instance-lock.js';
import type { Logger } from '../../core/logger.js';
import type { AuditRepository } from '../../db/repositories/audit-repository.js';
import type { DashboardStateRepository } from '../../db/repositories/dashboard-state-repository.js';
import type { ScheduleInstanceRow } from '../../db/repositories/schedule-instances-repository.js';
import {
  describeDiscordError,
  isUnknownMessage,
  type ApiMessageShape,
  type ChannelSearchResult,
  type DashboardGateway,
} from '../../discord/gateway.js';
import { isDashboardMessage, sortCandidatesNewestFirst } from './identity.js';
import {
  buildDashboardPayload,
  upcomingWindowUtcMs,
  type DashboardRenderInput,
} from './payload.js';

/**
 * Dashboard lifecycle (Phase 1, Slice 3; plan P1-01, P1-04, P1-07,
 * P1-17, P1-18, P1-21, P1-22, P1-23, P1-31, P1-32).
 *
 * Owns the persistent dashboard message: post on first build, edit
 * in place, recreate when the stored message is gone, reattach on
 * restart, move between channels, and rebuild on demand. Every
 * outbound Discord call is preceded immediately by an epoch
 * verification (P1-19); ownership loss throws LockLostError, which
 * the dispatcher turns into the terminal loss path.
 *
 * Safety invariants (from the accepted plan):
 * - The stored message ID in `dashboard_state` is authoritative
 *   whenever present and verified; the channel search is a recovery
 *   path only (P1-31/32).
 * - A replacement is created ONLY after confirmed deletion or
 *   authoritative absence (fetch 10008, or a completed search
 *   finding no candidate). A failed/ambiguous deletion or an
 *   inconclusive absence check parks needs_review WITHOUT creating
 *   and retains the old identity (P1-22).
 * - A recovery search must COMPLETE authoritatively before any
 *   create; a failed or incomplete search parks needs_review and
 *   creates nothing (P1-21).
 * - A wrong-channel stored message is never treated as missing: the
 *   bot keeps operating on it in its actual channel and parks
 *   needs_review (P1-32).
 * - An ambiguous edit outcome parks needs_review and is never
 *   blindly retried (P1-23). No exactly-once promise (D-P1-11).
 * - The hash check gates EDITS only — it never suppresses
 *   missing-message recovery, channel changes, or rebuilds (P1-22).
 */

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

export type DashboardAction = 'created' | 'edited' | 'adopted' | 'no-op';

export interface EnsureResult {
  outcome: 'delivered' | 'needs-review' | 'not-configured';
  action?: DashboardAction;
  messageId?: string;
  reason?: string;
}

export interface ChangeChannelResult {
  outcome: 'changed' | 'no-op' | 'needs-review';
  messageId?: string;
  reason?: string;
}

export interface DashboardLifecycleDeps {
  dashboardState: DashboardStateRepository;
  audit: AuditRepository;
  settings: SettingsService;
  schedule: DashboardScheduleRead;
  gateway: DashboardGateway;
  lock: InstanceLock;
  clock: Clock;
  logger: Logger;
  guildId: string;
}

const CHANNEL_ID_PATTERN = /^\d{16,20}$/;

export class DashboardLifecycle {
  constructor(private readonly deps: DashboardLifecycleDeps) {}

  /**
   * Verify epoch ownership immediately before a Discord call
   * (P1-19, R2-001.4). A mismatch marks the instance lost (terminal)
   * and throws — the caller must not make the call.
   */
  private verifyEpoch(): void {
    if (!this.deps.lock.verifyOwnership()) {
      throw new LockLostError('Instance lock ownership lost before a dashboard operation.', {
        epoch: this.deps.lock.ownershipEpoch ?? null,
      });
    }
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

  private configuredChannelId():
    | { ok: true; channelId: string }
    | { ok: false; reason: 'not-configured' | 'invalid-channel-id' } {
    const stored = this.deps.settings.get('dashboard_channel_id');
    if (stored === undefined || stored === '') return { ok: false, reason: 'not-configured' };
    if (!CHANNEL_ID_PATTERN.test(stored)) return { ok: false, reason: 'invalid-channel-id' };
    return { ok: true, channelId: stored };
  }

  /** Assemble the render input from current DB state (Slice 2
   * handoff): settings + schedule + injected clock. Live state is
   * null in Phase 1; VOD URLs arrive with stream records in Phase 2. */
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
      live: null,
    };
  }

  private persistState(update: {
    channelId?: string;
    messageId?: string;
    lastPayloadHash?: string;
    lastRenderedAt?: number;
  }): void {
    this.deps.dashboardState.upsert(this.deps.guildId, update);
  }

  // ---- Core cycle ----

  /**
   * One render cycle: bring the live dashboard message in line with
   * current DB state. Used by the dispatcher for jobs and by the
   * periodic tick (no job), and by startup reattach (P1-18). Returns
   * the outcome; the dispatcher maps it onto the job.
   */
  async ensureDashboard(): Promise<EnsureResult> {
    const configured = this.configuredChannelId();
    if (!configured.ok) {
      if (configured.reason === 'not-configured') return { outcome: 'not-configured' };
      return this.needsReview('invalid-channel-id');
    }
    this.verifyEpoch();
    const now = this.deps.clock.now();
    const built = buildDashboardPayload(this.renderInput(now));
    const state = this.deps.dashboardState.get(this.deps.guildId);
    if (state?.message_id !== null && state?.message_id !== undefined) {
      return this.reattachToStored(
        configured.channelId,
        state.message_id,
        state.channel_id,
        state.last_payload_hash,
        built,
        now,
      );
    }
    return this.recoverAndCreate(configured.channelId, built, now);
  }

  /** Startup reattach (P1-18): the same cycle, with no job — the
   * stored message is re-used, never re-posted. */
  async reattach(): Promise<EnsureResult> {
    return this.ensureDashboard();
  }

  private async reattachToStored(
    configuredChannelId: string,
    storedMessageId: string,
    storedChannelId: string | null,
    storedHash: string | null,
    built: ReturnType<typeof buildDashboardPayload>,
    now: number,
  ): Promise<EnsureResult> {
    let stored: ApiMessageShape | null;
    try {
      stored = await this.deps.gateway.fetchMessage(
        storedChannelId ?? configuredChannelId,
        storedMessageId,
      );
    } catch (error) {
      return this.needsReview('fetch-failed', { error: describeDiscordError(error) });
    }
    if (stored === null) {
      // Authoritative absence (10008 on fetch) — recover in the
      // configured channel.
      return this.recoverAndCreate(configuredChannelId, built, now);
    }
    if (stored.channel_id !== configuredChannelId) {
      // P1-32 wrong-channel: the stored message is NOT missing. Keep
      // operating on it in its actual channel, retain the stored
      // identity (dashboard_state unchanged), and park needs_review.
      return this.editInPlace({
        actualChannelId: stored.channel_id,
        recoveryChannelId: configuredChannelId,
        messageId: stored.id,
        storedHash,
        built,
        now,
        wrongChannel: true,
      });
    }
    if (storedHash === built.hash) {
      // Hash-equal: no Discord edit (P1-04). The fetch above is a
      // read, not an edit — it is how the message's existence is
      // verified each cycle.
      return { outcome: 'delivered', action: 'no-op', messageId: stored.id };
    }
    return this.editInPlace({
      actualChannelId: configuredChannelId,
      recoveryChannelId: configuredChannelId,
      messageId: stored.id,
      storedHash,
      built,
      now,
      wrongChannel: false,
    });
  }

  private async editInPlace(args: {
    actualChannelId: string;
    recoveryChannelId: string;
    messageId: string;
    storedHash: string | null;
    built: ReturnType<typeof buildDashboardPayload>;
    now: number;
    wrongChannel: boolean;
  }): Promise<EnsureResult> {
    this.verifyEpoch();
    try {
      await this.deps.gateway.editMessage(args.actualChannelId, args.messageId, args.built.message);
    } catch (error) {
      if (isUnknownMessage(error)) {
        // Authoritative absence discovered by the edit — recover in
        // the configured channel (P1-22).
        return this.recoverAndCreate(args.recoveryChannelId, args.built, args.now);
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
   * creating anything. Zero → create; exactly one → adopt + one
   * reconciling edit; more than one → adopt the newest + park
   * needs_review. A failed or incomplete search parks needs_review
   * and creates nothing. This is NOT Phase 2 reconciliation (one
   * channel, one message shape).
   */
  private async recoverAndCreate(
    channelId: string,
    built: ReturnType<typeof buildDashboardPayload>,
    now: number,
  ): Promise<EnsureResult> {
    this.verifyEpoch();
    let search: ChannelSearchResult;
    try {
      search = await this.deps.gateway.searchChannel(channelId);
    } catch (error) {
      return this.needsReview('search-failed', { error: describeDiscordError(error) });
    }
    if (!search.complete) {
      return this.needsReview('search-incomplete');
    }
    const candidates = sortCandidatesNewestFirst(
      search.messages.filter((m) => isDashboardMessage(m, this.deps.gateway.botUserId, channelId)),
    );
    if (candidates.length === 0) {
      return this.createFresh(channelId, built, now);
    }
    const newest = candidates[0];
    if (newest === undefined) {
      return this.needsReview('search-incomplete');
    }
    // Adopt the newest and perform exactly one reconciling edit so
    // the stored hash and the live message agree from then on (P1-32).
    this.verifyEpoch();
    try {
      await this.deps.gateway.editMessage(channelId, newest.id, built.message);
    } catch (error) {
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
    if (candidates.length > 1) {
      return this.needsReview('multiple-candidates', {
        action: 'adopted',
        messageId: newest.id,
        candidates: candidates.length,
      });
    }
    return { outcome: 'delivered', action: 'adopted', messageId: newest.id };
  }

  private async createFresh(
    channelId: string,
    built: ReturnType<typeof buildDashboardPayload>,
    now: number,
  ): Promise<EnsureResult> {
    this.verifyEpoch();
    let sent: { id: string; channelId: string };
    try {
      sent = await this.deps.gateway.sendMessage(channelId, built.message);
    } catch (error) {
      // Ambiguous: the send may have been accepted. Do not retry
      // blindly — the next cycle's recovery search will adopt the
      // message if it exists (P1-21).
      return this.needsReview('create-failed', { error: describeDiscordError(error) });
    }
    this.persistState({
      channelId: sent.channelId,
      messageId: sent.id,
      lastPayloadHash: built.hash,
      lastRenderedAt: now,
    });
    return { outcome: 'delivered', action: 'created', messageId: sent.id };
  }

  // ---- Channel change (P1-22) ----

  /**
   * Move the dashboard to another channel. Replacement requires
   * CONFIRMED deletion of the old message or authoritative absence
   * before anything is created (P1-22). A failed or ambiguous
   * deletion parks needs_review WITHOUT creating and leaves the
   * channel setting unchanged — the old dashboard stays active.
   *
   * Order note: the setting is updated BEFORE the create, not after.
   * If the create then fails, the next cycle finds the stored message
   * missing and recovers into the new channel (the setting already
   * points there) — the failure self-heals instead of stranding a
   * second dashboard in the new channel with state pointing at the
   * old one. The setting update and the state write are deliberately
   * not one transaction: the Discord create sits between them, and a
   * failed local transaction after a successful create is the
   * stranding case this order avoids.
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
      const result = await this.ensureDashboard();
      if (result.outcome === 'delivered' && result.messageId !== undefined) {
        return { outcome: 'changed', messageId: result.messageId };
      }
      return { outcome: 'needs-review', reason: result.reason ?? result.outcome };
    }
    this.verifyEpoch();
    const state = this.deps.dashboardState.get(this.deps.guildId);
    if (state?.message_id !== null && state?.message_id !== undefined) {
      const oldChannelId = state.channel_id ?? (configured.ok ? configured.channelId : undefined);
      if (oldChannelId !== undefined) {
        let old: ApiMessageShape | null;
        try {
          old = await this.deps.gateway.fetchMessage(oldChannelId, state.message_id);
        } catch (error) {
          return this.needsReviewChange('fetch-failed', {
            error: describeDiscordError(error),
          });
        }
        if (old !== null) {
          this.verifyEpoch();
          try {
            await this.deps.gateway.deleteMessage(old.channel_id, old.id);
          } catch (error) {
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
      }
    }
    // The old message is confirmed deleted or authoritatively absent.
    // (The moderator check above already narrowed the actor.)
    this.deps.settings.set('dashboard_channel_id', newChannelId, actor);
    const result = await this.ensureDashboard();
    if (result.outcome === 'delivered' && result.messageId !== undefined) {
      return { outcome: 'changed', messageId: result.messageId };
    }
    return { outcome: 'needs-review', reason: result.reason ?? result.outcome };
  }

  // ---- Rebuild (P1-32) ----

  /**
   * Explicit rebuild: delete the stored message AND any other
   * bot-authored dashboard-shaped messages found in the channel —
   * each deletion confirmed before the replacement is created — then
   * post fresh. Only this operation deletes on a search result
   * (P1-32); recovery never auto-deletes on a guess. A deletion
   * failure parks needs_review with NO create; messages already
   * deleted stay deleted, and the next rebuild attempt cleans the
   * rest.
   */
  async rebuild(actor: unknown): Promise<EnsureResult> {
    this.requireModerator(actor, 'dashboard.rebuild');
    const configured = this.configuredChannelId();
    if (!configured.ok) {
      if (configured.reason === 'not-configured') return { outcome: 'not-configured' };
      return this.needsReview('invalid-channel-id');
    }
    this.verifyEpoch();
    const now = this.deps.clock.now();
    const built = buildDashboardPayload(this.renderInput(now));
    let search: ChannelSearchResult;
    try {
      search = await this.deps.gateway.searchChannel(configured.channelId);
    } catch (error) {
      return this.needsReview('search-failed', { error: describeDiscordError(error) });
    }
    if (!search.complete) {
      return this.needsReview('search-incomplete');
    }
    const state = this.deps.dashboardState.get(this.deps.guildId);
    const toDelete = new Map<string, { channelId: string; id: string }>();
    if (state?.message_id !== null && state?.message_id !== undefined) {
      toDelete.set(state.message_id, {
        channelId: state.channel_id ?? configured.channelId,
        id: state.message_id,
      });
    }
    for (const message of search.messages) {
      if (isDashboardMessage(message, this.deps.gateway.botUserId, configured.channelId)) {
        toDelete.set(message.id, { channelId: message.channel_id, id: message.id });
      }
    }
    for (const target of toDelete.values()) {
      this.verifyEpoch();
      try {
        await this.deps.gateway.deleteMessage(target.channelId, target.id);
      } catch (error) {
        if (isUnknownMessage(error)) continue; // already gone — confirmed absence
        return this.needsReview('delete-failed', {
          error: describeDiscordError(error),
          messageId: target.id,
        });
      }
    }
    // All deletions confirmed: clear the stored identity, then create.
    this.deps.dashboardState.clearMessage(this.deps.guildId);
    return this.createFresh(configured.channelId, built, now);
  }
}
