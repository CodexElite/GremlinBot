import type { Clock } from '../../core/clock.js';
import { LockLostError } from '../../core/errors.js';
import type { InstanceLock } from '../../core/instance-lock.js';
import type { Logger } from '../../core/logger.js';
import type { AuditRepository } from '../../db/repositories/audit-repository.js';
import type { OutboxJobRow, OutboxRepository } from '../../db/repositories/outbox-repository.js';
import type { DashboardLifecycle } from './lifecycle.js';

/**
 * Dashboard-edit dispatcher (Phase 1, Slice 3; plan D-P1-01, D-P1-02,
 * P1-08, P1-09, P1-17, P1-19, P1-20).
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
 * Dispatch safety (P1-19): the job is claimed conditionally (only
 * while the claiming epoch is still current), the lifecycle verifies
 * epoch ownership immediately before every Discord call, and the job
 * is marked delivered only by a conditional update requiring the
 * claiming epoch to still equal the current epoch with the same
 * owner. A zero-row completion is the loss signal and follows the
 * terminal loss path (stop publishing, log, notify the owner).
 *
 * Serialization (P1-09/F-5): at most one cycle runs at a time — poll
 * and tick share one `running` guard, so edits cannot complete out
 * of order. A wake during a cycle sets a flag the cycle drains
 * afterwards; a change during dispatch enqueues exactly one
 * follow-up job (R2-007 coalescing), which the drain picks up.
 */

export interface DashboardDispatcherDeps {
  lifecycle: DashboardLifecycle;
  outbox: OutboxRepository;
  audit: AuditRepository;
  lock: InstanceLock;
  clock: Clock;
  logger: Logger;
  /** Called when ownership is proven lost (P1-19 terminal path). The
   * process wires this to shutdown; tests observe it. */
  onOwnershipLost?: (detail: { jobId?: number; reason: string }) => void;
}

export interface DashboardJobCounts {
  pending: number;
  needsReview: number;
  dead: number;
}

export class DashboardDispatcher {
  private running = false;
  private wakeRequested = false;
  private stopped = false;

  constructor(private readonly deps: DashboardDispatcherDeps) {}

  /**
   * Startup (P1-21 note): return stale `dispatching` jobs to pending
   * before the poll loop starts. A job in `dispatching` at startup was
   * claimed by a process that died before completing it; the payload
   * is regenerated at dispatch and the hash check decides whether an
   * edit is even needed, so re-dispatch cannot duplicate anything
   * visible. Called once, before the scheduler starts.
   */
  start(): void {
    const requeued = this.deps.outbox.requeueDispatching(this.deps.clock.now());
    if (requeued > 0) {
      this.deps.logger.info({ requeued }, 'dashboard dispatcher requeued stale dispatching jobs');
    }
  }

  stop(): void {
    this.stopped = true;
  }

  /**
   * Wake the dispatcher immediately after an enqueue (D-P1-02).
   * Serialized with the poll loop: a wake during a cycle only sets
   * the flag, and the cycle drains it afterwards.
   */
  wake(): void {
    this.wakeRequested = true;
    void this.poll();
  }

  /**
   * One poll cycle: dispatch the pending job (if any), draining
   * follow-ups enqueued during dispatch (P1-08). Called by the 2 s
   * scheduler job and by `wake()`.
   */
  async poll(): Promise<void> {
    if (this.stopped) return;
    if (this.running) {
      this.wakeRequested = true;
      return;
    }
    this.running = true;
    try {
      // Yield past the current synchronous stack: wake() is called
      // from inside the mutation transaction that enqueued the job,
      // and the poll must not read or claim the outbox until that
      // transaction commits.
      await Promise.resolve();
      for (;;) {
        if (this.stopped) break;
        const job = this.deps.outbox.getPendingDashboardEdit();
        if (job === undefined) break;
        await this.dispatchJob(job);
      }
    } finally {
      this.releaseCycle();
    }
  }

  /**
   * Periodic tick (D-P1-02, 5 min): regenerate from DB state even
   * with no job. Shares the cycle guard with poll(), so a tick never
   * runs concurrently with a dispatch.
   */
  async tick(): Promise<void> {
    if (this.stopped || this.running) return;
    this.running = true;
    try {
      await Promise.resolve();
      if (this.stopped) return;
      try {
        const result = await this.deps.lifecycle.ensureDashboard();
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
        this.deps.logger.error({ error }, 'dashboard tick failed');
      }
    } finally {
      this.releaseCycle();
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

  private releaseCycle(): void {
    this.running = false;
    if (this.wakeRequested && !this.stopped) {
      this.wakeRequested = false;
      void this.poll();
    }
  }

  private async dispatchJob(job: OutboxJobRow): Promise<void> {
    const now = this.deps.clock.now();
    const epoch = this.deps.lock.ownershipEpoch;
    if (epoch === undefined || !this.deps.lock.isOwner) {
      // No ownership (e.g. shutting down) — leave the job pending;
      // the lock-loss path owns the shutdown decision.
      this.deps.logger.warn({ jobId: job.id }, 'dashboard dispatch skipped: lock not owned');
      return;
    }
    const claimed = this.deps.outbox.claimDashboardEdit(
      job.id,
      this.deps.lock.instanceId,
      epoch,
      now,
    );
    if (!claimed) return; // superseded, claimed elsewhere, or ownership moved
    let result: Awaited<ReturnType<DashboardLifecycle['ensureDashboard']>>;
    try {
      result = await this.deps.lifecycle.ensureDashboard();
    } catch (error) {
      if (error instanceof LockLostError) {
        this.handleOwnershipLost(job.id, 'dispatch-lock-lost');
        return;
      }
      // Unexpected failure (bug, DB error): park so it does not spin.
      this.park(job, 'dispatch-error');
      return;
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
      }
      return;
    }
    if (result.outcome === 'needs-review') {
      this.park(job, result.reason ?? 'needs-review');
      return;
    }
    // not-configured: park so an admin sees it in /status (P1-17).
    this.park(job, 'not-configured');
  }

  private park(job: OutboxJobRow, reason: string): void {
    const now = this.deps.clock.now();
    if (this.deps.outbox.parkNeedsReview(job.id, now)) {
      this.deps.audit.record({
        actorId: 'system',
        action: 'dashboard.job.needs_review',
        detail: { jobId: job.id, reason, at: new Date(now).toISOString() },
      });
      this.deps.logger.warn({ jobId: job.id, reason }, 'dashboard job parked as needs_review');
    }
  }

  private handleOwnershipLost(jobId: number | undefined, reason: string): void {
    this.deps.logger.error(
      { jobId, reason, claimingEpoch: this.deps.lock.ownershipEpoch ?? null },
      'dashboard dispatcher lost ownership — stopping publishing (terminal for this run)',
    );
    this.stop();
    this.deps.onOwnershipLost?.(jobId === undefined ? { reason } : { jobId, reason });
  }
}
