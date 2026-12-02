import type Database from 'better-sqlite3';

/**
 * Append-only audit log (Spec §7, R2-002.6). Every security-relevant
 * action — settings writes and rejections, authorization denials,
 * self-healing recoveries — is recorded here with the actor, the
 * action, and a JSON detail. Rows are never edited or deleted by the
 * bot (this repository has no update or delete path). The detail must
 * never carry a requested or secret value: actor ID, key, and
 * timestamp only.
 */
export interface AuditEntry {
  actorId: string;
  action: string;
  /** JSON detail. Never include a requested/secret value — actor ID, key, timestamp only (R2-002.6). */
  detail: Record<string, unknown>;
}

/** Repository for the audit log. Writes are fire-and-forget inserts; there is no update or delete path. */
export class AuditRepository {
  constructor(private readonly db: Database.Database) {}

  /**
   * Record one audit entry. Returns the new row id. The detail is
   * stored as JSON; callers are responsible for keeping secrets out
   * of it — this method does not scrub.
   */
  record(entry: AuditEntry, now = Date.now()): number {
    const result = this.db
      .prepare('INSERT INTO audit_log (actor_id, action, detail, created_at) VALUES (?, ?, ?, ?)')
      .run(entry.actorId, entry.action, JSON.stringify(entry.detail), now);
    return Number(result.lastInsertRowid);
  }

  /** Search for any audit row naming an identifier (deletion verification, R2-006). */
  countNaming(identifier: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM audit_log WHERE actor_id = ? OR detail LIKE ?')
      .get(identifier, `%${identifier}%`) as { n: number };
    return row.n;
  }
}
