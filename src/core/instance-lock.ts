import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Logger } from '../core/logger.js';

/**
 * Single-instance lock with epoch fencing — Addendum R2 §A1 (R2-001) plus the
 * final-review criterion: supplement DB fencing with an OS-level exclusive
 * publisher lock (see os-lock.ts) for the single-host deployment.
 *
 * - owner_instance_id: fresh random ID per process start.
 * - ownership_epoch: increments on every acquisition/takeover; the fencing token.
 * - Acquisition/takeover is ONE conditional UPDATE in one transaction.
 * - Heartbeat every 15s (default). A heartbeat that finds a different owner or
 *   a higher epoch is proof of loss, not a transient error.
 * - Loss is TERMINAL for the run: stop publishing immediately, never
 *   re-acquire automatically (R2-001.5/6).
 * - Resumed-process detection (R2-001.7): monotonic vs wall-clock gap.
 */
/**
 * Clock for the instance lock. Two time sources are needed: wall time
 * for staleness, and monotonic time as a gap heuristic for a possible
 * suspension — wall time advancing well past monotonic time suggests
 * the process was suspended, but the divergence depends on platform
 * and clock behavior, so it is a heuristic, not guaranteed detection.
 * A suspected gap only triggers a fresh verifyOwnership() check.
 */
export interface Clock {
  /** Wall-clock time in UTC epoch milliseconds. */
  nowMs(): number;
  /** Monotonic milliseconds since an arbitrary origin; never jumps. */
  monotonicMs(): number;
}

/** The production clock: real wall time and `process.hrtime`. */
export const realClock: Clock = {
  nowMs: () => Date.now(),
  monotonicMs: () => Number(process.hrtime.bigint() / 1_000_000n),
};

/**
 * The database-backed single-instance lock (see the module header).
 * One instance per process; the instance ID is fresh on every start.
 * Ownership is proven by the epoch, not by the process being alive —
 * every dispatch decision re-verifies it.
 */
export class InstanceLock {
  readonly instanceId: string = randomUUID();
  private epoch: number | undefined;
  private lost = false;
  private lastMonotonicMs: number | undefined;
  private lastWallMs: number | undefined;

  constructor(
    private readonly db: Database.Database,
    private readonly staleSeconds: number,
    private readonly logger: Logger,
    private readonly clock: Clock = realClock,
  ) {}

  /** The epoch this process acquired, or undefined when it holds no lock. */
  get ownershipEpoch(): number | undefined {
    return this.epoch;
  }

  /** True once ownership was lost. Loss is terminal and never clears. */
  get isLost(): boolean {
    return this.lost;
  }

  /**
   * True when this process still holds its acquired epoch locally and has
   * not been marked lost. This is local state, not freshly verified
   * ownership — use verifyOwnership() when current proof is needed.
   */
  get isOwner(): boolean {
    return this.epoch !== undefined && !this.lost;
  }

  /** Conditional acquisition/takeover in a single transaction (R2-001.2).
   * P0-R11: (1) a terminally lost instance must never re-acquire — the
   * lost-state guard is checked first, before any DB write; (2) the
   * acquired epoch is read atomically with the acquisition, inside the
   * same transaction, so a takeover between the UPDATE and a separate
   * SELECT cannot return a stale/wrong epoch. */
  acquire(): boolean {
    if (this.lost) {
      this.logger.warn(
        { instanceId: this.instanceId },
        'instance lock acquisition refused: ownership was terminally lost',
      );
      return false;
    }
    const now = this.clock.nowMs();
    const cutoff = now - this.staleSeconds * 1000;
    const acquireTx = this.db.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE instance_lock SET owner_instance_id = ?, ownership_epoch = ownership_epoch + 1,
             acquired_at = ?, heartbeat_at = ?
           WHERE id = 1 AND (owner_instance_id IS NULL OR heartbeat_at IS NULL OR heartbeat_at < ?)`,
        )
        .run(this.instanceId, now, now, cutoff);
      if (result.changes !== 1) return null;
      const row = this.db
        .prepare('SELECT ownership_epoch FROM instance_lock WHERE id = 1')
        .get() as {
        ownership_epoch: number;
      };
      return row.ownership_epoch;
    });
    const acquiredEpoch = acquireTx();
    if (acquiredEpoch === null) {
      this.logger.warn({ instanceId: this.instanceId }, 'instance lock not acquired');
      return false;
    }
    this.epoch = acquiredEpoch;
    this.lastMonotonicMs = this.clock.monotonicMs();
    this.lastWallMs = now;
    this.logger.info(
      { instanceId: this.instanceId, ownershipEpoch: this.epoch },
      'instance lock acquired',
    );
    return true;
  }

  /** Heartbeat (R2-001.3). Returns false — and marks loss — if ownership moved. */
  heartbeat(): boolean {
    if (this.epoch === undefined || this.lost) return false;
    const now = this.clock.nowMs();
    const mono = this.clock.monotonicMs();
    if (this.lastMonotonicMs !== undefined && this.lastWallMs !== undefined) {
      const wallElapsed = now - this.lastWallMs;
      const monoElapsed = mono - this.lastMonotonicMs;
      // R2-001.7: suspended longer than the stale threshold → suspect.
      if (wallElapsed - monoElapsed > this.staleSeconds * 1000) {
        this.logger.warn(
          { wallElapsed, monoElapsed },
          'possible suspension detected; verifying lock ownership before any dispatch',
        );
        if (!this.verifyOwnership()) {
          this.markLost('suspension-epoch-moved');
          return false;
        }
      }
    }
    this.lastMonotonicMs = mono;
    this.lastWallMs = now;
    const result = this.db
      .prepare(
        `UPDATE instance_lock SET heartbeat_at = ?
         WHERE id = 1 AND owner_instance_id = ? AND ownership_epoch = ?`,
      )
      .run(now, this.instanceId, this.epoch);
    if (result.changes !== 1) {
      this.markLost('heartbeat-epoch-mismatch');
      return false;
    }
    return true;
  }

  /** Verify ownership immediately before a dispatch (R2-001.4). */
  verifyOwnership(): boolean {
    if (this.epoch === undefined || this.lost) return false;
    const row = this.db
      .prepare('SELECT owner_instance_id, ownership_epoch FROM instance_lock WHERE id = 1')
      .get() as { owner_instance_id: string | null; ownership_epoch: number };
    const ok = row.owner_instance_id === this.instanceId && row.ownership_epoch === this.epoch;
    if (!ok) this.markLost('verify-epoch-mismatch');
    return ok;
  }

  /** RACE NOTE (final-review criterion): even a successful verifyOwnership()
   * check and the following Discord call are not atomic — ownership can be
   * lost in between. That is why every dispatched job carries its claiming
   * epoch (outbox_jobs.claiming_epoch), why a possibly-sent job is left in
   * `dispatching` for the new owner to reconcile (R2-001.5, A5), and why the
   * dispatcher must never assume a job delivered or failed on loss. The
   * verify-then-dispatch window is narrowed, not eliminated; reconciliation
   * is the correctness mechanism. See test/recovery/race-window.test.ts. */
  markLost(reason: string): void {
    if (this.lost) return;
    this.lost = true;
    this.logger.error(
      { instanceId: this.instanceId, ownershipEpoch: this.epoch, reason },
      'instance lock lost — stopping publishing immediately (terminal for this run)',
    );
  }

  /** Best-effort release on clean shutdown, only if still owner.
   * P0-R11: release must not leave misleading local ownership state —
   * the local epoch is always cleared, so `isOwner`, `heartbeat()` and
   * `verifyOwnership()` are all false after release, whether or not the
   * DB row was still ours. The terminal `lost` flag is preserved: a
   * lost instance stays lost even after release. */
  release(): void {
    const epoch = this.epoch;
    this.epoch = undefined;
    this.lastMonotonicMs = undefined;
    this.lastWallMs = undefined;
    if (epoch === undefined || this.lost) return;
    try {
      this.db
        .prepare(
          'UPDATE instance_lock SET owner_instance_id = NULL, heartbeat_at = NULL WHERE id = 1 AND owner_instance_id = ? AND ownership_epoch = ?',
        )
        .run(this.instanceId, epoch);
    } catch {
      // Release is best-effort on shutdown; local state is already cleared.
    }
  }
}
