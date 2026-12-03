import type { Clock } from '../../core/clock.js';
import { LockLostError } from '../../core/errors.js';
import type { InstanceLock } from '../../core/instance-lock.js';
import type { Logger } from '../../core/logger.js';
import type { TombstoneStore } from '../../core/tombstones.js';
import type { AuditRepository } from '../../db/repositories/audit-repository.js';
import type { OutboxJobRow, OutboxRepository } from '../../db/repositories/outbox-repository.js';
import { describeDiscordError } from '../../discord/gateway.js';
import { ExecutorStoppedError, LifecycleExecutor } from './executor.js';
import type { ChangeChannelResult, DashboardLifecycle, EnsureResult } from './lifecycle.js';
import type { LinkDiagnostic } from './payload.js';
import type { ResumeOutcome } from '../privacy/purge-service.js';

/**
 * Dashboard-edit dispatcher (Phase 1, Slice 3; plan D-P1-01, D-P1-02,
 * P1-08, P1-09, P1-17, P1-19, P1-20; Issue #9 corrective P1-R10–R14).
 *
 * Scoped to `dashboard-edit` jobs ONLY — the general outbox
 * dispatcher (announce/recap kinds, channel-search reconciliation,
 * R2-005) stays Phase 2. It polls every 2 s (a Scheduler job in
 * `src/index.ts`) and is woken immediately on enqueue
 * (ScheduleService calls `wake()` after enqueueing), so criterion 1's
 * 10 s bound is met with margin. A 5-minute tick regenerates from DB
 * state even with no job — window rollover, and the demonstrably
 * recoverable fallback when a mutation's enqueue was lost (P1-20).
 *
 * Serialization (P1-R10): startup reattach, poll, tick, and admin
 * operations (channel change, rebuild) ALL run through one shared
 * `LifecycleExecutor` — a single serialized boundary, so lifecycle
 * operations can never interleave. The dispatcher gates on readiness
 * (logged in, P1-R10): poll/tick are no-ops until `markReady()` runs
 * after login, and admin operations return needs-review 'not-ready'.
 * `stop()` drains the in-flight operation before the publisher lock
 * is released (P1-R10); the ownership-loss path only requests the
 * stop synchronously (awaiting the drain from inside a running
 * operation would deadlock).
 *
 * Dispatch safety (P1-19): the job is claimed conditionally (only
 * while the claiming epoch is still current), the lifecycle verifies
 * epoch ownership immediately before every Discord call, and the job
 * is marked delivered only by a conditional update requiring the
 * claiming epoch to still equal the current epoch with the same
 * owner. A zero-row completion is the loss signal and follows the
 * terminal loss path (stop publishing, log, notify the owner).
 *
 * No-progress bound (P1-R11): a claim that fails because ownership
 * moved is verified and takes the terminal path; a claim that fails
 * because the job was superseded re-reads the queue, but the same
 * job failing to claim repeatedly is bounded — the loop breaks
 * instead of spinning forever on one pending row.
 */

/** Dependencies for the dashboard-edit dispatcher. The dispatcher
 * owns the executor and the readiness flag; the lifecycle owns the
 * Discord calls and the durable state. */
export interface DashboardDispatcherDeps {
  lifecycle: DashboardLifecycle;
  outbox: OutboxRepository;
  audit: AuditRepository;
  lock: InstanceLock;
  clock: Clock;
  logger: Logger;
  /** Deletion tombstones (Slice 5, P1-24/F-5): every cycle and every
   * admin operation checks the publish gate before touching
   * Discord — never silent publishing past unverifiable tombstones. */
  tombstones: TombstoneStore;
  /**
   * Resume unfinished purges when the gate is closed (Slice 5,
   * P1-33/34). Called from inside the dispatcher's own executor
   * turn, so the resume must NOT re-enter the executor — the purge
   * service's resume is written for exactly that. Optional: without
   * it the gate still refuses, and a purge re-run or a restart
   * resumes instead.
   */
  resumeUnfinished?: () => Promise<ResumeOutcome>;
  /** Called when ownership is proven lost (P1-19 terminal path). The
   * process wires this to shutdown; tests observe it. */
  onOwnershipLost?: (detail: { jobId?: number; reason: string }) => void;
}

/** Stuck-job counts for /status (P1-17): pending work, jobs parked
 * as needs-review, and jobs in the terminal dead state. */
export interface DashboardJobCounts {
  pending: number;
  needsReview: number;
  dead: number;
}

/** Same job failing to claim this many times in a row ends the poll
 * cycle (P1-R11). A claim fails legitimately when a schedule change
 * supersedes the pending job between the read and the claim — but
 * that advances the queue to a NEW job, so the same ID failing
 * repeatedly means something is wrong, not racing. */
export const MAX_NO_PROGRESS_CLAIMS = 3;

/**
 * The dashboard-edit dispatcher (see the module header for the
 * dispatch-safety and serialization invariants). It owns one
 * `LifecycleExecutor` and a readiness flag, claims jobs
 * conditionally under the current ownership epoch, and maps
 * lifecycle outcomes onto job states. `poll()` and `tick()` never
 * throw; admin facades (`reattach`, `changeChannel`, `rebuild`)
 * return a needs-review result on loss/stop but propagate
 * authorization and validation errors to the caller.
 */
export class DashboardDispatcher {
  private readonly executor = new LifecycleExecutor();
  private ready = false;
  private stopped = false;
  private lastDiagnostics: LinkDiagnostic[] = [];
  /** Throttle for purge-resume attempts while the tombstone gate is
   * closed: a failed purge is retried at most once a minute, not
   * every 2 s poll cycle. */
  private lastResumeAttemptAt = 0;
  /** Throttle for the gate-refusal log line: same reason, at most once a minute. */
  private lastGateRefusalLogAt = 0;

  constructor(private readonly deps: DashboardDispatcherDeps) {}

  /**
   * Run a function through the shared executor (Slice 5, P1-24):
   * the purge service's serialization boundary. A purge running
   * here cannot interleave with a dispatch, a tick, or an admin
   * operation — the purge waits for / blocks in-flight dashboard
   * dispatch for the guild instead of racing it.
   */
  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.executor.run(fn);
  }

  /**
   * Tombstone publish gate (Slice 5, P1-24/F-5). True when the store
   * allows publishing. When the gate is closed, first try a verified
   * recovery when the store is latched degraded (P1-R21 follow-up,
   * D-P1-58) — a save that failed ambiguously may have landed after
   * all, and recovery re-reads the file to prove it — then resume
   * unfinished purges once (both throttled to one attempt a minute
   * — a failed purge or a failed recovery must not be retried every
   * poll cycle), then re-check. A still-closed gate refuses the
   * cycle: no job is claimed, no lifecycle call is made, and the
   * refusal is logged at most once a minute. The gate is checked
   * inside the executor turn, so the resume and the refusal are
   * serialized with dispatch.
   */
  private async ensurePublishable(): Promise<boolean> {
    if (this.deps.tombstones.canPublish()) return true;
    const now = this.deps.clock.now();
    if (now - this.lastResumeAttemptAt >= 60_000) {
      this.lastResumeAttemptAt = now;
      if (this.deps.tombstones.isDegraded()) {
        // attemptRecovery never throws for a merely unreadable
        // file; it returns false and the gate stays closed.
        this.deps.tombstones.attemptRecovery();
      }
      if (this.deps.resumeUnfinished !== undefined) {
        try {
          const outcome = await this.deps.resumeUnfinished();
          if (outcome.failed.length > 0) {
            this.deps.logger.warn(
              { failed: outcome.failed.map((failure) => failure.hash) },
              'purge resume had failures; publishing stays refused',
            );
          }
        } catch (error) {
          this.deps.logger.error(
            { error: describeDiscordError(error) },
            'purge resume failed; publishing stays refused',
          );
        }
      }
    }
    if (this.deps.tombstones.canPublish()) return true;
    if (now - this.lastGateRefusalLogAt >= 60_000) {
      this.lastGateRefusalLogAt = now;
      this.deps.logger.warn('dashboard dispatch refused: tombstone gate is closed (see /status)');
    }
    return false;
  }

  /** Latest render diagnostics (P1-R14), for /status. Empty when the
   * last render was clean. */
  get diagnostics(): LinkDiagnostic[] {
    return [...this.lastDiagnostics];
  }

  /**
   * Startup (P1-21 note, P1-R11): atomically coalesce stale
   * `dispatching` jobs with the pending queue before the poll loop
   * starts. A job in `dispatching` at startup was claimed by a
   * process that died before completing it; the payload is
   * regenerated at dispatch and the hash check decides whether an
   * edit is even needed, so re-dispatch cannot duplicate anything
   * visible. Called once, after login, before the first poll.
   */
  start(): void {
    const { requeued, superseded } = this.deps.outbox.reconcileStaleDispatching(
      this.deps.clock.now(),
    );
    if (requeued > 0 || superseded > 0) {
      this.deps.logger.info(
        { requeued, superseded },
        'dashboard dispatcher reconciled stale dispatching jobs',
      );
      this.deps.audit.record({
        actorId: 'system',
        action: 'dashboard.dispatcher.reconciled',
        detail: { requeued, superseded, at: new Date(this.deps.clock.now()).toISOString() },
      });
    }
  }

  /** Mark the dispatcher ready to publish (P1-R10): called after
   * Discord login succeeds. Before this, poll/tick are no-ops and
   * admin operations fail closed as 'not-ready'. */
  markReady(): void {
    this.ready = true;
  }

  /** Request a stop (P1-R10): no new work starts, queued work is
   * cancelled, and the in-flight operation is awaited before this
   * resolves — the shutdown path awaits it before releasing the
   * publisher lock. */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.executor.stop();
  }

  /** Synchronous stop request for use INSIDE a running operation
   * (ownership loss): marks stopped and cancels queued work, but
   * does not await the drain — awaiting it from inside the operation
   * would deadlock. The shutdown path's stop() drains afterwards. */
  private requestStop(): void {
    this.stopped = true;
    this.executor.beginStop();
  }

  /**
   * Wake the dispatcher immediately after an enqueue (D-P1-02).
   * Serialized with the poll loop through the shared executor; a
   * wake during a cycle queues behind it. A rejection is logged, not
   * left unhandled (P1-R11) — poll() itself never throws, so this is
   * defence in depth.
   */
  wake(): void {
    void this.poll().catch((error: unknown) => {
      this.deps.logger.error(
        { error: describeDiscordError(error) },
        'dashboard dispatcher wake failed',
      );
    });
  }

  /**
   * One poll cycle: dispatch the pending job (if any), draining
   * follow-ups enqueued during dispatch (P1-08). Called by the 2 s
   * scheduler job and by `wake()`. Never throws.
   */
  async poll(): Promise<void> {
    if (this.stopped || !this.ready) return;
    try {
      await this.executor.run(async () => {
        // Yield past the current synchronous stack: wake() is called
        // from inside the mutation transaction that enqueued the job,
        // and the poll must not read or claim the outbox until that
        // transaction commits.
        await Promise.resolve();
        // Tombstone gate (Slice 5, P1-24/F-5): refuse the whole
        // cycle while a purge is unfinished, the key is unusable,
        // or a restore marker stands.
        if (!(await this.ensurePublishable())) return;
        let noProgress = 0;
        let lastFailedJobId: number | undefined;
        for (;;) {
          if (this.stopped) break;
          const job = this.deps.outbox.getPendingDashboardEdit();
          if (job === undefined) break;
          const outcome = await this.dispatchJob(job);
          if (outcome === 'done') {
            noProgress = 0;
            lastFailedJobId = undefined;
            continue;
          }
          if (outcome === 'claim-failed') {
            // The job was superseded between the read and the claim
            // — the queue advanced, so re-read. The same ID failing
            // repeatedly is bounded (P1-R11).
            if (job.id === lastFailedJobId) {
              noProgress += 1;
              if (noProgress >= MAX_NO_PROGRESS_CLAIMS) {
                this.deps.logger.warn(
                  { jobId: job.id, attempts: noProgress },
                  'dashboard poll: same job failed to claim repeatedly; ending cycle',
                );
                break;
              }
            } else {
              noProgress = 1;
              lastFailedJobId = job.id;
            }
            continue;
          }
          // 'not-owner': the terminal loss path already ran (or the
          // lock was never acquired) — end the cycle.
          break;
        }
      });
    } catch (error) {
      if (error instanceof ExecutorStoppedError) return;
      this.deps.logger.error({ error: describeDiscordError(error) }, 'dashboard poll failed');
    }
  }

  /**
   * Periodic tick (D-P1-02, 5 min): regenerate from DB state even
   * with no job. Shares the executor with poll(), so a tick never
   * runs concurrently with a dispatch. Never throws.
   */
  async tick(): Promise<void> {
    if (this.stopped || !this.ready) return;
    try {
      await this.executor.run(async () => {
        await Promise.resolve();
        if (this.stopped) return;
        // Tombstone gate (Slice 5, P1-24/F-5): same refusal as the
        // poll cycle — the tick regenerates from DB state and would
        // publish, so it checks first.
        if (!(await this.ensurePublishable())) return;
        try {
          // Gate re-check immediately before the publish-driving
          // call (P1-R24): the cycle-entry check ran earlier in this
          // same executor turn, but this is the point where
          // publishing actually starts — re-checking here means the
          // refusal is decided as close to the publish as the
          // dispatcher can get it. The lifecycle still re-checks
          // immediately before each Discord call as the last line
          // of defence; this check closes the window between cycle
          // entry and the lifecycle call.
          if (!this.deps.tombstones.canPublish()) {
            this.deps.logger.warn('dashboard tick refused: tombstone gate closed');
            return;
          }
          const result = await this.deps.lifecycle.ensureDashboard();
          this.surfaceDiagnostics(result.diagnostics);
          // Terminal loss check after the last call (P1-R14).
          if (this.deps.lock.isLost) {
            this.handleOwnershipLost(undefined, 'tick-terminal-loss');
            return;
          }
          if (result.outcome === 'needs-review') {
            this.deps.audit.record({
              actorId: 'system',
              action: 'dashboard.tick.needs_review',
              detail: {
                reason: result.reason ?? 'needs-review',
                at: new Date(this.deps.clock.now()).toISOString(),
              },
            });
            this.deps.logger.warn({ reason: result.reason }, 'dashboard tick needs review');
          }
        } catch (error) {
          if (error instanceof LockLostError) {
            this.handleOwnershipLost(undefined, 'tick-lock-lost');
            return;
          }
          this.deps.logger.error({ error: describeDiscordError(error) }, 'dashboard tick failed');
        }
      });
    } catch (error) {
      if (error instanceof ExecutorStoppedError) return;
      this.deps.logger.error({ error: describeDiscordError(error) }, 'dashboard tick failed');
    }
  }

  /**
   * Startup reattach (P1-18) through the shared boundary (P1-R10):
   * the stored message is re-used, never re-posted. Non-fatal — a
   * needs-review outcome is logged and the poll loop retries.
   */
  async reattach(): Promise<EnsureResult> {
    if (!this.ready) return { outcome: 'needs-review', reason: 'not-ready' };
    try {
      const result = await this.executor.run(async () => {
        if (!(await this.ensurePublishable())) {
          return { outcome: 'needs-review', reason: 'tombstone-gate' } as EnsureResult;
        }
        return this.deps.lifecycle.reattach();
      });
      this.surfaceDiagnostics(result.diagnostics);
      if (this.deps.lock.isLost) {
        this.handleOwnershipLost(undefined, 'reattach-terminal-loss');
        return { outcome: 'needs-review', reason: 'lock-lost' };
      }
      return result;
    } catch (error) {
      if (error instanceof ExecutorStoppedError) {
        return { outcome: 'needs-review', reason: 'stopped' };
      }
      if (error instanceof LockLostError) {
        this.handleOwnershipLost(undefined, 'reattach-lock-lost');
        return { outcome: 'needs-review', reason: 'lock-lost' };
      }
      throw error;
    }
  }

  /** Admin channel change through the shared boundary (P1-R10).
   * Authorization/validation errors propagate to the caller (the
   * Slice 4 command turns them into an ephemeral reply). */
  async changeChannel(newChannelId: string, actor: unknown): Promise<ChangeChannelResult> {
    if (!this.ready) return { outcome: 'needs-review', reason: 'not-ready' };
    try {
      const result = await this.executor.run(async () => {
        if (!(await this.ensurePublishable())) {
          return { outcome: 'needs-review', reason: 'tombstone-gate' } as ChangeChannelResult;
        }
        return this.deps.lifecycle.changeChannel(newChannelId, actor);
      });
      this.surfaceDiagnostics(result.diagnostics);
      if (this.deps.lock.isLost) {
        this.handleOwnershipLost(undefined, 'admin-terminal-loss');
        return { outcome: 'needs-review', reason: 'lock-lost' };
      }
      return result;
    } catch (error) {
      if (error instanceof ExecutorStoppedError) {
        return { outcome: 'needs-review', reason: 'stopped' };
      }
      if (error instanceof LockLostError) {
        this.handleOwnershipLost(undefined, 'admin-lock-lost');
        return { outcome: 'needs-review', reason: 'lock-lost' };
      }
      throw error;
    }
  }

  /** Admin rebuild through the shared boundary (P1-R10). */
  async rebuild(actor: unknown): Promise<EnsureResult> {
    if (!this.ready) return { outcome: 'needs-review', reason: 'not-ready' };
    try {
      const result = await this.executor.run(async () => {
        if (!(await this.ensurePublishable())) {
          return { outcome: 'needs-review', reason: 'tombstone-gate' } as EnsureResult;
        }
        return this.deps.lifecycle.rebuild(actor);
      });
      this.surfaceDiagnostics(result.diagnostics);
      if (this.deps.lock.isLost) {
        this.handleOwnershipLost(undefined, 'admin-terminal-loss');
        return { outcome: 'needs-review', reason: 'lock-lost' };
      }
      return result;
    } catch (error) {
      if (error instanceof ExecutorStoppedError) {
        return { outcome: 'needs-review', reason: 'stopped' };
      }
      if (error instanceof LockLostError) {
        this.handleOwnershipLost(undefined, 'admin-lock-lost');
        return { outcome: 'needs-review', reason: 'lock-lost' };
      }
      throw error;
    }
  }

  /**
   * Admin refresh (Slice 4, `/dashboard refresh`): regenerate and
   * edit-if-changed through the shared serialized executor, with the
   * same readiness gate, diagnostics surfacing, and terminal-loss
   * handling as rebuild. The lifecycle call does NOT carry adminRetry
   * semantics (P1-R19, D-P1-27): a refresh never bypasses an
   * unresolved barrier to create — it reports needs-review unless
   * the live outcome is verified.
   */
  async refresh(actor: unknown): Promise<EnsureResult> {
    if (!this.ready) return { outcome: 'needs-review', reason: 'not-ready' };
    try {
      const result = await this.executor.run(async () => {
        if (!(await this.ensurePublishable())) {
          return { outcome: 'needs-review', reason: 'tombstone-gate' } as EnsureResult;
        }
        return this.deps.lifecycle.refresh(actor);
      });
      this.surfaceDiagnostics(result.diagnostics);
      if (this.deps.lock.isLost) {
        this.handleOwnershipLost(undefined, 'admin-terminal-loss');
        return { outcome: 'needs-review', reason: 'lock-lost' };
      }
      return result;
    } catch (error) {
      if (error instanceof ExecutorStoppedError) {
        return { outcome: 'needs-review', reason: 'stopped' };
      }
      if (error instanceof LockLostError) {
        this.handleOwnershipLost(undefined, 'admin-lock-lost');
        return { outcome: 'needs-review', reason: 'lock-lost' };
      }
      throw error;
    }
  }

  /** Stuck-job counts for /status (P1-17). */
  getJobCounts(): DashboardJobCounts {
    return {
      pending: this.deps.outbox.countByKindAndState('dashboard-edit', 'pending'),
      needsReview: this.deps.outbox.countByKindAndState('dashboard-edit', 'needs_review'),
      dead: this.deps.outbox.countByKindAndState('dashboard-edit', 'dead'),
    };
  }

  /**
   * Surface render diagnostics (P1-R14): the dispatcher keeps the
   * latest set for /status and audits + logs when they CHANGE (not
   * on every cycle — an invalid stored URL would otherwise spam the
   * audit log every 5 minutes). Diagnostics are already sanitized
   * (field + reason code, never the raw URL).
   */
  private surfaceDiagnostics(diagnostics: LinkDiagnostic[] | undefined): void {
    const next = diagnostics ?? [];
    if (JSON.stringify(next) === JSON.stringify(this.lastDiagnostics)) return;
    this.lastDiagnostics = [...next];
    if (next.length === 0) return;
    this.deps.audit.record({
      actorId: 'system',
      action: 'dashboard.render.diagnostics',
      detail: { diagnostics: next, at: new Date(this.deps.clock.now()).toISOString() },
    });
    this.deps.logger.warn({ diagnostics: next }, 'dashboard render diagnostics');
  }

  /**
   * Dispatch one pending job: claim it conditionally under the
   * current epoch, run one lifecycle cycle, then complete it
   * conditionally (delivered) or park it (needs-review). Returns
   * `'done'` when the job reached a terminal state for this cycle,
   * `'claim-failed'` when the claim lost a race (the poll loop
   * re-reads the queue), and `'not-owner'` when ownership is gone
   * (the terminal loss path already ran — the poll loop ends).
   */
  private async dispatchJob(job: OutboxJobRow): Promise<'done' | 'claim-failed' | 'not-owner'> {
    const now = this.deps.clock.now();
    const epoch = this.deps.lock.ownershipEpoch;
    if (epoch === undefined || !this.deps.lock.isOwner) {
      // No ownership (e.g. shutting down) — leave the job pending;
      // the lock-loss path owns the shutdown decision.
      if (this.deps.lock.isLost) {
        this.handleOwnershipLost(job.id, 'dispatch-not-owner');
      } else {
        this.deps.logger.warn({ jobId: job.id }, 'dashboard dispatch skipped: lock not owned');
      }
      return 'not-owner';
    }
    const claimed = this.deps.outbox.claimDashboardEdit(
      job.id,
      this.deps.lock.instanceId,
      epoch,
      now,
    );
    if (!claimed) {
      // Ownership moved between the read and the claim, or the job
      // was superseded. Verify (marks lost on mismatch) and take the
      // terminal path on loss; otherwise the queue advanced and the
      // poll loop re-reads (P1-R11).
      if (!this.deps.lock.verifyOwnership()) {
        this.handleOwnershipLost(job.id, 'claim-epoch-mismatch');
        return 'not-owner';
      }
      return 'claim-failed';
    }
    let result: EnsureResult;
    try {
      // Gate re-check inside the executor turn, immediately before
      // the publish-driving call (P1-R24): the cycle-entry check
      // ran when the job was read, and the claim has happened since
      // — a purge cannot interleave between this check and the
      // publish, because the purge needs this same executor. A
      // closed gate parks the job as 'tombstone-gate' (non-blocking:
      // the refusal is transient by design) instead of publishing
      // past it. The lifecycle re-checks immediately before each
      // Discord call as the last line of defence.
      if (!this.deps.tombstones.canPublish()) {
        this.park(job, 'tombstone-gate');
        return 'done';
      }
      result = await this.deps.lifecycle.ensureDashboard();
    } catch (error) {
      if (error instanceof LockLostError) {
        this.handleOwnershipLost(job.id, 'dispatch-lock-lost');
        return 'not-owner';
      }
      // Unexpected failure (bug, DB error): park so it does not spin.
      this.park(job, 'dispatch-error');
      return 'done';
    }
    this.surfaceDiagnostics(result.diagnostics);
    // Terminal loss check after the last call (P1-R14): do not
    // complete or park a job for a process that no longer owns the
    // lock — the conditional completion below would fail anyway, but
    // the explicit check takes the terminal path instead of parking.
    if (this.deps.lock.isLost) {
      this.handleOwnershipLost(job.id, 'dispatch-terminal-loss');
      return 'not-owner';
    }
    if (result.outcome === 'delivered') {
      const completed = this.deps.outbox.completeDashboardEdit(
        job.id,
        this.deps.lock.instanceId,
        epoch,
        result.messageId ?? null,
        this.deps.clock.now(),
      );
      if (!completed) {
        // Ownership moved between claim and completion (P1-19) — the
        // conditional update affecting zero rows is the loss signal.
        this.handleOwnershipLost(job.id, 'complete-epoch-mismatch');
        return 'not-owner';
      }
      return 'done';
    }
    if (result.outcome === 'needs-review') {
      this.park(job, result.reason ?? 'needs-review');
      return 'done';
    }
    // not-configured: park so an admin sees it in /status (P1-17).
    this.park(job, 'not-configured');
    return 'done';
  }

  /**
   * Park a job as needs_review, epoch-fenced (P1-R14): the park only
   * lands while this dispatcher still holds the claiming epoch. A
   * false return means ownership moved — take the terminal path
   * instead of silently continuing.
   */
  private park(job: OutboxJobRow, reason: string): void {
    const now = this.deps.clock.now();
    const epoch = this.deps.lock.ownershipEpoch;
    if (epoch === undefined) {
      this.deps.logger.warn({ jobId: job.id, reason }, 'dashboard park skipped: no epoch');
      return;
    }
    const parked = this.deps.outbox.parkNeedsReview(
      job.id,
      now,
      epoch,
      this.deps.lock.instanceId,
      reason,
    );
    if (!parked) {
      // Ownership moved between dispatch and park, or the job left
      // pending/dispatching some other way — verify and take the
      // terminal path on loss.
      if (!this.deps.lock.verifyOwnership()) {
        this.handleOwnershipLost(job.id, 'park-epoch-mismatch');
      }
      return;
    }
    this.deps.audit.record({
      actorId: 'system',
      action: 'dashboard.job.needs_review',
      detail: { jobId: job.id, reason, at: new Date(now).toISOString() },
    });
    this.deps.logger.warn({ jobId: job.id, reason }, 'dashboard job parked as needs_review');
  }

  /**
   * Terminal ownership-loss path (P1-19): log, request the stop
   * synchronously (never await the drain from inside a running
   * operation), and notify the owner via `onOwnershipLost`. After
   * this, no publishing happens for the rest of the run.
   */
  private handleOwnershipLost(jobId: number | undefined, reason: string): void {
    this.deps.logger.error(
      { jobId, reason, claimingEpoch: this.deps.lock.ownershipEpoch ?? null },
      'dashboard dispatcher lost ownership — stopping publishing (terminal for this run)',
    );
    // Synchronous only: awaiting the drain from inside a running
    // operation would deadlock (P1-R10). The shutdown path drains.
    this.requestStop();
    this.deps.onOwnershipLost?.(jobId === undefined ? { reason } : { jobId, reason });
  }
}
