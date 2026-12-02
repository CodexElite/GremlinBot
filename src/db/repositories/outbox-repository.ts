import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';

export interface OutboxJobRow {
  id: number;
  idempotency_key: string;
  kind: string;
  payload: string;
  state: string;
  attempts: number;
  next_attempt_at: number | null;
  claimed_by: string | null;
  claimed_at: number | null;
  claiming_epoch: number | null;
  result_message_id: string | null;
  result_thread_id: string | null;
  created_at: number;
  updated_at: number;
}

/**
 * Repository for the transactional outbox (`outbox_jobs`). Slice 1 covers
 * ONLY the `dashboard-edit` kind (R2-007): at most one pending
 * dashboard-edit job exists (schema-enforced partial unique index), and
 * enqueueing supersedes the older pending job in the same transaction as
 * its insert. Announcement/recap kinds belong to Phase 2 and have no
 * methods here.
 *
 * Every method in this repository runs inside the CALLER's transaction —
 * none of them opens one. The schedule service wraps mutation + enqueue
 * in a single transaction (plan P1-20), so a mutation is never persisted
 * without its dashboard job.
 */
export class OutboxRepository {
  constructor(private readonly db: Database.Database) {}

  /**
   * Enqueue a dashboard-edit job for the guild, superseding any pending
   * one (state → 'superseded', never deleted, so the trail survives).
   * The stored payload is a trigger only — the dispatcher regenerates
   * the real payload from current DB state at dispatch (R2-007.2).
   */
  enqueueDashboardEdit(guildId: string, reason: string, now = Date.now()): number {
    this.db
      .prepare(
        `UPDATE outbox_jobs SET state = 'superseded', updated_at = ?
         WHERE kind = 'dashboard-edit' AND state = 'pending'`,
      )
      .run(now);
    const result = this.db
      .prepare(
        `INSERT INTO outbox_jobs (idempotency_key, kind, payload, state, attempts, created_at, updated_at)
         VALUES (?, 'dashboard-edit', ?, 'pending', 0, ?, ?)`,
      )
      .run(
        `dashboard-edit:${guildId}:${now}:${randomUUID()}`,
        JSON.stringify({ guildId, reason }),
        now,
        now,
      );
    return Number(result.lastInsertRowid);
  }

  getPendingDashboardEdit(): OutboxJobRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM outbox_jobs
         WHERE kind = 'dashboard-edit' AND state = 'pending'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get() as OutboxJobRow | undefined;
  }

  /**
   * Claim a pending dashboard-edit job for dispatch (Slice 3, P1-19).
   * Conditional: only a job still pending is claimed, the claim
   * records who claimed it and under which ownership epoch, AND the
   * claiming epoch must still be the current epoch in `instance_lock`
   * — a process that already lost ownership cannot claim. Returns
   * false when the job is no longer pending (superseded, or claimed
   * by another dispatcher) or ownership has moved — the caller
   * dispatches nothing.
   */
  claimDashboardEdit(
    jobId: number,
    claimedBy: string,
    claimingEpoch: number,
    now = Date.now(),
  ): boolean {
    const result = this.db
      .prepare(
        `UPDATE outbox_jobs
         SET state = 'dispatching', claimed_by = ?, claimed_at = ?, claiming_epoch = ?, updated_at = ?
         WHERE id = ? AND kind = 'dashboard-edit' AND state = 'pending'
           AND ? = (SELECT ownership_epoch FROM instance_lock WHERE id = 1)
           AND ? = (SELECT owner_instance_id FROM instance_lock WHERE id = 1)`,
      )
      .run(claimedBy, now, claimingEpoch, now, jobId, claimingEpoch, claimedBy);
    return result.changes === 1;
  }

  /**
   * Mark a claimed job delivered — ONLY when the claiming owner still
   * holds the claiming epoch (Slice 3, P1-19). The conditional update
   * requires the job's claiming epoch to equal the CURRENT epoch in
   * `instance_lock` and the claimer to equal the CURRENT owner, so a
   * process that lost ownership between dispatch and completion cannot
   * mark the job delivered. The conditional update affecting zero rows
   * is itself the loss signal. Returns false on zero rows affected.
   */
  completeDashboardEdit(
    jobId: number,
    claimedBy: string,
    claimingEpoch: number,
    resultMessageId: string | null,
    now = Date.now(),
  ): boolean {
    const result = this.db
      .prepare(
        `UPDATE outbox_jobs
         SET state = 'delivered', result_message_id = ?, updated_at = ?
         WHERE id = ? AND kind = 'dashboard-edit' AND state = 'dispatching'
           AND claimed_by = ?
           AND claiming_epoch = ?
           AND claiming_epoch = (SELECT ownership_epoch FROM instance_lock WHERE id = 1)
           AND claimed_by = (SELECT owner_instance_id FROM instance_lock WHERE id = 1)`,
      )
      .run(resultMessageId, now, jobId, claimedBy, claimingEpoch);
    return result.changes === 1;
  }

  /**
   * Park a pending or dispatching job as needs_review (Slice 3, P1-23).
   * The job stays visible for an admin (/status) instead of being
   * blindly retried; a later change enqueues a fresh job that
   * regenerates from current DB state. Never throws when the job is
   * already in a terminal state — the park is a no-op then.
   */
  parkNeedsReview(jobId: number, now = Date.now()): boolean {
    const result = this.db
      .prepare(
        `UPDATE outbox_jobs SET state = 'needs_review', updated_at = ?
         WHERE id = ? AND kind = 'dashboard-edit' AND state IN ('pending', 'dispatching')`,
      )
      .run(now, jobId);
    return result.changes === 1;
  }

  /**
   * Return stale `dispatching` dashboard-edit jobs to pending (Slice 3,
   * P1-21 note). A job in `dispatching` at startup was claimed by a
   * process that died before completing it; the payload is regenerated
   * at dispatch and the hash check decides whether an edit is even
   * needed, so re-dispatch cannot duplicate anything visible. Called
   * once at startup, before the poll loop starts.
   */
  requeueDispatching(now = Date.now()): number {
    const result = this.db
      .prepare(
        `UPDATE outbox_jobs
         SET state = 'pending', claimed_by = NULL, claimed_at = NULL, claiming_epoch = NULL, updated_at = ?
         WHERE kind = 'dashboard-edit' AND state = 'dispatching'`,
      )
      .run(now);
    return result.changes;
  }

  /** Stuck-job visibility for /status (P1-17): count by kind + state. */
  countByKindAndState(kind: string, state: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM outbox_jobs WHERE kind = ? AND state = ?')
      .get(kind, state) as { n: number };
    return row.n;
  }

  getById(jobId: number): OutboxJobRow | undefined {
    return this.db.prepare('SELECT * FROM outbox_jobs WHERE id = ?').get(jobId) as
      | OutboxJobRow
      | undefined;
  }

  countByState(state: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM outbox_jobs WHERE state = ?')
      .get(state) as { n: number };
    return row.n;
  }

  countPendingByKind(kind: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM outbox_jobs WHERE kind = ? AND state = 'pending'")
      .get(kind) as { n: number };
    return row.n;
  }
}
