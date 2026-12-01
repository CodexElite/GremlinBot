import type Database from 'better-sqlite3';

export interface AuditEntry {
  actorId: string;
  action: string;
  /** JSON detail. Never include a requested/secret value — actor ID, key, timestamp only (R2-002.6). */
  detail: Record<string, unknown>;
}

export class AuditRepository {
  constructor(private readonly db: Database.Database) {}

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
