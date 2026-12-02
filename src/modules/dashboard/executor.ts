import { AppError } from '../../core/errors.js';

/**
 * One shared serialized execution boundary for every dashboard
 * lifecycle operation (Phase 1, Slice 3 corrective, Issue #9
 * P1-R10; mutual exclusion hardened in the Issue #9 follow-up):
 * startup reattach, poll cycles, ticks, and admin operations
 * (channel change, rebuild) all run through the same executor, so
 * two lifecycle operations can never interleave — the Slice 3 race
 * where a rebuild's deletions and a poll's create ran concurrently,
 * and where startup reattach ran outside the dispatcher's guard, is
 * closed by construction.
 *
 * Guarantees:
 * - Mutual exclusion, no barging gap: at most one operation runs at
 *   a time, and ownership is TRANSFERRED directly from the releasing
 *   operation to the next queued waiter — the lock is never released
 *   to "free" and re-acquired, so a new caller arriving between a
 *   release and a waiter's resume cannot take it first. (The first
 *   Issue #9 corrective released the lock before waking the waiter,
 *   which let a barging run acquire in the gap while the resumed
 *   waiter then set locked=true without rechecking — two operations
 *   overlapping. That is fixed here: a waiter resumes already owning
 *   the lock, and queued waiters are served in order.)
 * - Shutdown: `beginStop()` marks the executor stopped and wakes
 *   queued waiters (they throw `ExecutorStoppedError`); `drain()`
 *   waits for the in-flight operation to finish. The shutdown path
 *   calls `stop()` (both), which never starts new work and never
 *   returns while an operation is mid-flight — so the publisher lock
 *   is only released after the last lifecycle write has landed.
 * - `run()` never starts work after `beginStop()`/`stop()`.
 */
/** Thrown when `run()` is called — or a queued operation resumes —
 * after the executor has been stopped. Callers treat it as "no work
 * was started", not as a failure. */
export class ExecutorStoppedError extends AppError {
  constructor(message = 'Dashboard lifecycle executor stopped.') {
    super('EXECUTOR_STOPPED', message);
  }
}

/**
 * The single serialized execution boundary for dashboard lifecycle
 * operations (see the module header for the guarantees: direct
 * ownership transfer with no barging gap, shutdown drain, no work
 * after stop). The dispatcher owns one instance and routes startup
 * reattach, poll, tick, and admin operations through it; the
 * lifecycle itself stays executor-unaware.
 */
export class LifecycleExecutor {
  private stopped = false;
  private locked = false;
  /**
   * Queued waiters. Each is resolved with whether it now OWNS the
   * lock: `true` on a direct transfer from the releasing operation,
   * `false` when woken by `beginStop()` (no ownership — the waiter
   * must throw without touching the lock).
   */
  private waiters: Array<(ownsLock: boolean) => void> = [];
  private drainResolvers: Array<() => void> = [];

  /** True once `beginStop()` or `stop()` has been called. */
  get isStopped(): boolean {
    return this.stopped;
  }

  /** Queue behind in-flight work. Throws ExecutorStoppedError when
   * the executor is stopped (before starting, or while waiting). A
   * waiter resumes already owning the lock (transferred on release),
   * so no new caller can barge in ahead of it. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.stopped) throw new ExecutorStoppedError();
    if (this.locked) {
      const ownsLock = await new Promise<boolean>((resolve) => this.waiters.push(resolve));
      if (!ownsLock) {
        // Woken by beginStop(): we never owned the lock.
        throw new ExecutorStoppedError();
      }
      if (this.stopped) {
        // Stop was requested after the lock was transferred to us but
        // before we resumed: hand the lock on and refuse to run.
        this.release();
        throw new ExecutorStoppedError();
      }
    } else {
      // No await between the stopped check above and setting the lock
      // here, so stop() cannot interleave and leave a run starting
      // after the drain has returned.
      this.locked = true;
    }
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  /**
   * Hand the lock to the next queued waiter, or free it when nobody
   * waits. Ownership is transferred directly — `locked` stays true
   * across the handoff, so there is no gap in which a new `run()`
   * could acquire ahead of the waiter (P1-R10 follow-up).
   */
  private release(): void {
    const next = this.waiters.shift();
    if (next !== undefined) {
      next(true);
    } else {
      this.locked = false;
      this.maybeResolveDrain();
    }
  }

  /** Stop queueing new work and wake queued waiters (they throw
   * ExecutorStoppedError). The in-flight operation, if any, is NOT
   * cancelled — use `drain()` to wait for it. Synchronous, so it is
   * safe to call from inside a running operation (e.g. the ownership-
   * loss path), where awaiting the drain would deadlock. */
  beginStop(): void {
    this.stopped = true;
    const queued = this.waiters.splice(0);
    for (const wake of queued) wake(false);
    if (!this.locked) this.maybeResolveDrain();
  }

  /** Wait for the in-flight operation (if any) to finish. Queued
   * operations were already woken by `beginStop()` and throw instead
   * of running, so the drain completes once the current operation
   * returns. */
  async drain(): Promise<void> {
    if (!this.locked && this.waiters.length === 0) return;
    await new Promise<void>((resolve) => this.drainResolvers.push(resolve));
  }

  /** beginStop() + drain(): no new work starts, and the call only
   * resolves once the in-flight operation has finished. */
  async stop(): Promise<void> {
    this.beginStop();
    await this.drain();
  }

  private maybeResolveDrain(): void {
    if (this.locked || this.waiters.length > 0) return;
    const resolvers = this.drainResolvers.splice(0);
    for (const resolve of resolvers) resolve();
  }
}
