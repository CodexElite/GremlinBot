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
