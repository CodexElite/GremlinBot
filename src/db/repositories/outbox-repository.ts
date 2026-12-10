import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { escapeLike } from '../json-scrub.js';

/** One row of `outbox_jobs`: a unit of work to deliver, its state, its claim (if any), and its result. The payload is a trigger only — the dispatcher regenerates the real payload from current DB state. */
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

  /** The single pending dashboard-edit job, newest first — or undefined when the queue is empty. At most one can exist (partial unique index). */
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
   * Park a pending or dispatching job as needs_review (Slice 3, P1-23),
   * epoch-fenced (P1-R14): the park only lands while the parking owner
   * still holds the claiming epoch — a process that lost ownership
   * between dispatch and park cannot rewrite the job's state. The
   * park reason is recorded in the payload (P1-R12 review gate): the
   * payload is a trigger only, so carrying the reason there costs no
   * schema change and lets the lifecycle tell a blocking park
   * (dashboard state uncertain) from a transient one. Returns false
   * when the job is already terminal or ownership has moved — the
   * caller treats a false return as the loss signal.
   */
  parkNeedsReview(
    jobId: number,
    now: number,
    claimingEpoch: number,
    claimedBy: string,
    reason: string,
  ): boolean {
    const row = this.db
      .prepare('SELECT payload FROM outbox_jobs WHERE id = ? AND kind = ?')
      .get(jobId, 'dashboard-edit') as { payload: string } | undefined;
    if (row === undefined) return false;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(row.payload) as Record<string, unknown>;
    } catch {
      payload = {};
    }
    payload['parkedReason'] = reason;
    const result = this.db
      .prepare(
        `UPDATE outbox_jobs SET state = 'needs_review', payload = ?, updated_at = ?
         WHERE id = ? AND kind = 'dashboard-edit' AND state IN ('pending', 'dispatching')
           AND ? = (SELECT ownership_epoch FROM instance_lock WHERE id = 1)
           AND ? = (SELECT owner_instance_id FROM instance_lock WHERE id = 1)`,
      )
      .run(JSON.stringify(payload), now, jobId, claimingEpoch, claimedBy);
    return result.changes === 1;
  }

  /**
   * Atomically coalesce stale `dispatching` jobs with the pending
   * queue (P1-R11). A job in `dispatching` at startup was claimed by
   * a process that died before completing it. The old
   * `requeueDispatching` blindly set them all pending, which violates
   * the unique pending index (`uq_outbox_one_pending_dashboard`) when
   * a follow-up already exists. Instead, in ONE transaction: if a
   * pending job already exists, every stale job is superseded (rows
   * preserved — history, never deleted); otherwise the NEWEST stale
   * job returns to pending (claim cleared) and any older ones are
   * superseded. The payload is regenerated at dispatch and the hash
   * check decides whether an edit is even needed, so re-dispatch
   * cannot duplicate anything visible.
   */
  reconcileStaleDispatching(now = Date.now()): { requeued: number; superseded: number } {
    const reconcile = this.db.transaction(() => {
      const stale = this.db
        .prepare(
          `SELECT id FROM outbox_jobs
           WHERE kind = 'dashboard-edit' AND state = 'dispatching'
           ORDER BY created_at DESC, id DESC`,
        )
        .all() as { id: number }[];
      if (stale.length === 0) return { requeued: 0, superseded: 0 };
      const pending = this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM outbox_jobs
           WHERE kind = 'dashboard-edit' AND state = 'pending'`,
        )
        .get() as { n: number };
      if (pending.n > 0) {
        this.db
          .prepare(
            `UPDATE outbox_jobs SET state = 'superseded', updated_at = ?
             WHERE kind = 'dashboard-edit' AND state = 'dispatching'`,
          )
          .run(now);
        return { requeued: 0, superseded: stale.length };
      }
      const newest = stale[0];
      if (newest === undefined) return { requeued: 0, superseded: 0 };
      this.db
        .prepare(
          `UPDATE outbox_jobs
           SET state = 'pending', claimed_by = NULL, claimed_at = NULL, claiming_epoch = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(now, newest.id);
      if (stale.length > 1) {
        this.db
          .prepare(
            `UPDATE outbox_jobs SET state = 'superseded', updated_at = ?
             WHERE kind = 'dashboard-edit' AND state = 'dispatching'`,
          )
          .run(now);
      }
      return { requeued: 1, superseded: stale.length - 1 };
    });
    return reconcile();
  }

  /** Parked dashboard-edit jobs, with the reason each was parked under
   * (P1-R12 review gate). A corrupt payload reads as an unknown reason
   * (null) — the gate treats unknown as blocking, fail closed. */
  listNeedsReviewDashboardEdits(): { id: number; parkedReason: string | null }[] {
    const rows = this.db
      .prepare(
        `SELECT id, payload FROM outbox_jobs
         WHERE kind = 'dashboard-edit' AND state = 'needs_review'
         ORDER BY created_at DESC`,
      )
      .all() as { id: number; payload: string }[];
    return rows.map((row) => {
      let parkedReason: string | null = null;
      try {
        const payload = JSON.parse(row.payload) as Record<string, unknown>;
        parkedReason = typeof payload['parkedReason'] === 'string' ? payload['parkedReason'] : null;
      } catch {
        parkedReason = null;
      }
      return { id: row.id, parkedReason };
    });
  }

  /**
   * Resolve parked dashboard-edit jobs after an explicit admin
   * operation completed (P1-R12 review gate): the admin's rebuild or
   * channel change is the resolution, so stale needs_review jobs are
   * superseded — rows preserved, never deleted. Automatic cycles never
   * call this; only a delivered admin operation does.
   */
  resolveNeedsReviewDashboardEdits(now = Date.now()): number {
    const result = this.db
      .prepare(
        `UPDATE outbox_jobs SET state = 'superseded', updated_at = ?
         WHERE kind = 'dashboard-edit' AND state = 'needs_review'`,
      )
      .run(now);
    return result.changes;
  }

  /**
   * Record durable operation intent (P1-R10/R12/R13 follow-up): a
   * review barrier persisted BEFORE an ambiguous or destructive
   * external call (a create, a rebuild deletion, a channel-change
   * deletion), so a crash before any park — or a failure on a path
   * that has no job to park (tick, startup reattach, admin) — still
   * leaves a gate that blocks automatic creates. The barrier IS a
   * needs_review dashboard-edit job carrying its reason in
   * `parkedReason`, so the existing review gate reads it with no
   * schema change, and it never disturbs the pending queue (only
   * `pending` jobs are subject to the unique pending index, and
   * enqueueing supersedes pending jobs only). Cleared only on
   * verified resolution (see `clearNeedsReviewByReasons`) or by a
   * delivered admin operation (`resolveNeedsReviewDashboardEdits`).
   */
  recordReviewBarrier(guildId: string, reason: string, now = Date.now()): number {
    const result = this.db
      .prepare(
        `INSERT INTO outbox_jobs (idempotency_key, kind, payload, state, attempts, created_at, updated_at)
         VALUES (?, 'dashboard-edit', ?, 'needs_review', 0, ?, ?)`,
      )
      .run(
        `barrier:${reason}:${now}:${randomUUID()}`,
        JSON.stringify({ guildId, parkedReason: reason, barrier: true }),
        now,
        now,
      );
    return Number(result.lastInsertRowid);
  }

  /**
   * Clear needs_review dashboard-edit jobs (parked jobs and review
   * barriers alike — both carry their reason in `parkedReason`)
   * whose reason is one of `reasons`, superseding them (rows
   * preserved). Call only when the outcome those reasons describe
   * is VERIFIED resolved — e.g. a single-candidate adopt or a
   * verified no-op proves the live dashboard is the intended one,
   * so create-intent gates recorded against it are stale. Reasons
   * unrelated to the verified outcome (a failed deletion, an
   * identity mismatch) are untouched: only an admin operation
   * resolves those.
   */
  clearNeedsReviewByReasons(reasons: string[], now = Date.now()): number {
    if (reasons.length === 0) return 0;
    const jobs = this.listNeedsReviewDashboardEdits();
    const ids = jobs
      .filter((job) => job.parkedReason !== null && reasons.includes(job.parkedReason))
      .map((job) => job.id);
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(',');
    const result = this.db
      .prepare(
        `UPDATE outbox_jobs SET state = 'superseded', updated_at = ?
         WHERE id IN (${placeholders}) AND kind = 'dashboard-edit' AND state = 'needs_review'`,
      )
      .run(now, ...ids);
    return result.changes;
  }

  /** Stuck-job visibility for /status (P1-17): count by kind + state. */
  countByKindAndState(kind: string, state: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM outbox_jobs WHERE kind = ? AND state = ?')
      .get(kind, state) as { n: number };
    return row.n;
  }

  /**
   * IDs of jobs of a kind in a state, oldest first, bounded. /status
   * shows parked and interrupted IDs so an operator can address
   * `/announce-review` at a specific job; IDs only, never payloads.
   */
  jobIdsByState(kind: string, state: string, limit = 10): number[] {
    const rows = this.db
      .prepare(
        'SELECT id FROM outbox_jobs WHERE kind = ? AND state = ? ORDER BY created_at, id LIMIT ?',
      )
      .all(kind, state, limit) as Array<{ id: number }>;
    return rows.map((row) => row.id);
  }

  /** Read one job by id. Returns undefined when no such job exists. */
  getById(jobId: number): OutboxJobRow | undefined {
    return this.db.prepare('SELECT * FROM outbox_jobs WHERE id = ?').get(jobId) as
      | OutboxJobRow
      | undefined;
  }

  /** How many jobs are in a given state, across all kinds. */
  countByState(state: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM outbox_jobs WHERE state = ?')
      .get(state) as { n: number };
    return row.n;
  }

  /** How many pending jobs of a kind exist. For `dashboard-edit` this is 0 or 1 by the partial unique index. */
  countPendingByKind(kind: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM outbox_jobs WHERE kind = ? AND state = 'pending'")
      .get(kind) as { n: number };
    return row.n;
  }

  /** Count potentially unsettled POSTs, optionally restricted to payloads naming an identifier. */
  countUnresolvedAnnouncementSends(identifier?: string): number {
    const pattern = identifier === undefined ? null : `%${escapeLike(identifier)}%`;
    return this.db
      .prepare(
        `SELECT count(*) FROM outbox_jobs
       WHERE kind = 'announce' AND state IN ('dispatching', 'needs_review')
         AND (? IS NULL OR payload LIKE ? ESCAPE ?)
         AND CASE WHEN json_valid(payload)
           THEN coalesce(json_type(payload, '$.sendStarted') != 'false', 1)
           ELSE 1 END`,
      )
      .pluck()
      .get(pattern, pattern, '\\') as number;
  }

  /** Search for any job whose payload names an identifier (deletion verification, R2-006). */
  countNaming(identifier: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM outbox_jobs WHERE payload LIKE ? ESCAPE ?')
      .get(`%${escapeLike(identifier)}%`, '\\') as { n: number };
    return row.n;
  }

  /** Every job whose payload names an identifier, any state, oldest first. */
  listNaming(identifier: string): OutboxJobRow[] {
    return this.db
      .prepare('SELECT * FROM outbox_jobs WHERE payload LIKE ? ESCAPE ? ORDER BY created_at, id')
      .all(`%${escapeLike(identifier)}%`, '\\') as OutboxJobRow[];
  }

  /**
   * Purge step (P1-11): replace a job's payload with a scrubbed
   * version (identifier removed), keeping the job itself — used for
   * shared jobs and for jobs already terminal (delivered,
   * superseded, dead), whose payload is a record that must stop
   * naming the person. Returns true when a row changed.
   */
  scrubPayload(jobId: number, payload: string, now = Date.now()): boolean {
    const result = this.db
      .prepare('UPDATE outbox_jobs SET payload = ?, updated_at = ? WHERE id = ?')
      .run(payload, now, jobId);
    return result.changes === 1;
  }

  /**
   * Purge step (P1-11): cancel a person-only job — state to `dead`
   * with its payload scrubbed, so the cancelled job neither runs
   * nor keeps naming the person. Only non-terminal states
   * (pending, dispatching, needs_review) can be cancelled; a
   * terminal job is scrubbed instead (see `scrubPayload`). A
   * `dispatching` job cancelled here is a stale claim by
   * construction: purges run through the dispatcher's executor,
   * so no dispatch is live while a purge runs. Returns true when
   * a row changed.
   */
  cancelJob(jobId: number, payload: string, now = Date.now()): boolean {
    const result = this.db
      .prepare(
        `UPDATE outbox_jobs SET state = 'dead', payload = ?, updated_at = ?
         WHERE id = ? AND state IN ('pending', 'dispatching', 'needs_review')`,
      )
      .run(payload, now, jobId);
    return result.changes === 1;
  }
}
