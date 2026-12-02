import { AppError } from '../../core/errors.js';

/**
 * One shared serialized execution boundary for every dashboard
 * lifecycle operation (Phase 1, Slice 3 corrective, Issue #9
 * P1-R10): startup reattach, poll cycles, ticks, and admin
 * operations (channel change, rebuild) all run through the same
 * executor, so two lifecycle operations can never interleave — the
 * Slice 3 race where a rebuild's deletions and a poll's create ran
 * concurrently, and where startup reattach ran outside the
 * dispatcher's guard, is closed by construction.
 *
 * Guarantees:
 * - Serialization, not FIFO fairness: at most one operation runs at
 *   a time; a queued operation waits for its turn, but a new caller
 *   that arrives in the gap between one operation releasing and the
 *   next queued waiter resuming may take the lock first. Ordering
 *   between operations is not promised — only that they never
 *   overlap.
 * - Shutdown: `beginStop()` marks the executor stopped and wakes
 *   queued waiters (they throw `ExecutorStoppedError`); `drain()`
 *   waits for the in-flight operation to finish. The shutdown path
 *   calls `stop()` (both), which never starts new work and never
 *   returns while an operation is mid-flight — so the publisher lock
 *   is only released after the last lifecycle write has landed.
 * - `run()` never starts work after `beginStop()`/`stop()`.
 */
export class ExecutorStoppedError extends AppError {
  constructor(message = 'Dashboard lifecycle executor stopped.') {
    super('EXECUTOR_STOPPED', message);
  }
}

export class LifecycleExecutor {
  private stopped = false;
  private locked = false;
  private waiters: Array<() => void> = [];
  private drainResolvers: Array<() => void> = [];

  get isStopped(): boolean {
    return this.stopped;
  }

  /** Queue behind in-flight work. Throws ExecutorStoppedError when
   * the executor is stopped (before starting, or while waiting). */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.stopped) throw new ExecutorStoppedError();
    if (this.locked) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
      if (this.stopped) {
        this.maybeResolveDrain();
        throw new ExecutorStoppedError();
      }
    }
    // No await between the stopped check above and setting the lock
    // here, so stop() cannot interleave and leave a run starting
    // after the drain has returned.
    this.locked = true;
    try {
      return await fn();
    } finally {
      this.locked = false;
      const next = this.waiters.shift();
      if (next !== undefined) next();
      else this.maybeResolveDrain();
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
    for (const wake of queued) wake();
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
