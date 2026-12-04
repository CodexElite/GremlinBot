import type Database from 'better-sqlite3';
import { containsIdentifier, escapeLike, scrubIdentifier } from '../json-scrub.js';
import { ANONYMIZED_ACTOR } from '../../core/constants.js';

/**
 * Append-only audit log (Spec §7, R2-002.6). Every security-relevant
 * action — settings writes and rejections, authorization denials,
 * self-healing recoveries — is recorded here with the actor, the
 * action, and a JSON detail. Rows are never edited or deleted by the
 * bot in normal operation (this repository has no general update or
 * delete path). The detail must never carry a requested or secret value: actor ID, key, and
 * timestamp only.
 *
 * Two sanctioned exceptions (Slice 5, P1-14/P1-24/P1-27) exist, both
 * owner-only maintenance operations, never available to ordinary
 * commands: deletion purges anonymize/scrub rows naming a deleted
 * identifier (the row itself survives — attribution is replaced,
 * never deleted, per D-P1-03), and retention pruning deletes rows
 * older than the configured audit retention window. Both are
 * documented here so a future reader does not mistake them for a
 * general mutation path.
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

  /** Count durable announcement recovery outcomes within audit retention. */
  announcementReconciliationCounts(): { delivered: number; missing: number; uncertain: number } {
    return this.db
      .prepare(
        `SELECT count(CASE WHEN reason = 'delivered' THEN 1 END) AS delivered,
          count(CASE WHEN reason = 'confirmed-missing' THEN 1 END) AS missing,
          count(CASE WHEN reason NOT IN ('delivered', 'confirmed-missing') THEN 1 END) AS uncertain
        FROM (SELECT CASE WHEN json_valid(detail) THEN json_extract(detail, '$.reason') END AS reason
              FROM audit_log WHERE action = 'announcement.reconciliation')`,
      )
      .get() as { delivered: number; missing: number; uncertain: number };
  }

  /** Search for any audit row naming an identifier (deletion verification, R2-006). */
  countNaming(identifier: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM audit_log WHERE actor_id = ? OR detail LIKE ? ESCAPE ?')
      .get(identifier, `%${escapeLike(identifier)}%`, '\\') as { n: number };
    return row.n;
  }

  /**
   * Purge step (P1-27): replace an actor's ID with the anonymized
   * marker on every row they authored. The rows survive — only the
   * attribution changes (D-P1-03). Returns the rows changed.
   */
  anonymizeActor(identifier: string): number {
    return this.db
      .prepare('UPDATE audit_log SET actor_id = ? WHERE actor_id = ?')
      .run(ANONYMIZED_ACTOR, identifier).changes;
  }

  /**
   * Purge step (P1-27): replace the identifier inside the JSON
   * detail of every row whose detail names it. Rows whose detail
   * does not actually contain the identifier (a LIKE false positive
   * is impossible for digit identifiers, but the check is cheap)
   * are left untouched. Returns the rows changed.
   */
  scrubDetail(identifier: string): number {
    const rows = this.db
      .prepare('SELECT id, detail FROM audit_log WHERE detail LIKE ? ESCAPE ?')
      .all(`%${escapeLike(identifier)}%`, '\\') as { id: number; detail: string }[];
    const update = this.db.prepare('UPDATE audit_log SET detail = ? WHERE id = ?');
    let changed = 0;
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.detail);
      } catch {
        continue;
      }
      if (!containsIdentifier(parsed, identifier)) continue;
      update.run(JSON.stringify(scrubIdentifier(parsed, identifier, ANONYMIZED_ACTOR)), row.id);
      changed += 1;
    }
    return changed;
  }

  /**
   * Retention pruning (P1-14): delete audit rows older than the
   * cutoff (epoch ms). One of the two sanctioned exceptions to the
   * append-only norm — see the module header. Returns rows deleted.
   */
  pruneOlderThan(cutoffMs: number): number {
    return this.db.prepare('DELETE FROM audit_log WHERE created_at < ?').run(cutoffMs).changes;
  }
}
