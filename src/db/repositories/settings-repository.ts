import type Database from 'better-sqlite3';
import { containsIdentifier, escapeLike, scrubIdentifier } from '../json-scrub.js';
import { ANONYMIZED_ACTOR } from '../../core/constants.js';

/**
 * Guild settings storage (`settings` table). This repository is dumb
 * storage only — it knows nothing about authorization: the settings
 * service is the single write path and enforces policy before any
 * call reaches here. Values are stored as raw strings; callers
 * interpret them. `updated_by` records the actor who last wrote the
 * key, for the audit trail.
 *
 * Slice 5 adds two purge steps (P1-27) that are the only updates
 * this repository performs outside the settings service: anonymize
 * `updated_by` and scrub values naming a deleted identifier. They
 * are maintenance operations owned by the purge service, not a
 * second write path for ordinary settings changes.
 */
export interface SettingsRow {
  key: string;
  value: string;
  updated_at: number;
  updated_by: string;
}

/** Plain storage for guild settings. No policy is enforced here — see the module header. */
export class SettingsRepository {
  constructor(private readonly db: Database.Database) {}

  /** Read one setting by key. Returns undefined when the key was never set. */
  get(key: string): SettingsRow | undefined {
    return this.db.prepare('SELECT * FROM settings WHERE key = ?').get(key) as
      | SettingsRow
      | undefined;
  }

  /**
   * Insert or replace a setting, stamping who wrote it and when.
   * No authorization check happens here — the settings service must
   * have already allowed the write.
   */
  upsert(key: string, value: string, updatedBy: string, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value,
           updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .run(key, value, now, updatedBy);
  }

  /** All settings, ordered by key. */
  list(): SettingsRow[] {
    return this.db.prepare('SELECT * FROM settings ORDER BY key').all() as SettingsRow[];
  }

  /** Search for any setting naming an identifier (deletion verification, R2-006). */
  countNaming(identifier: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM settings WHERE updated_by = ? OR value LIKE ? ESCAPE ?')
      .get(identifier, `%${escapeLike(identifier)}%`, '\\') as { n: number };
    return row.n;
  }

  /**
   * Purge step (P1-27): replace an actor's ID with the anonymized
   * marker on every setting they last wrote. The setting itself
   * survives — only the attribution changes (D-P1-03). Returns the
   * rows changed.
   */
  anonymizeUpdatedBy(identifier: string): number {
    return this.db
      .prepare('UPDATE settings SET updated_by = ? WHERE updated_by = ?')
      .run(ANONYMIZED_ACTOR, identifier).changes;
  }

  /**
   * Purge step (P1-27): replace the identifier inside the stored
   * value of every setting whose value names it. Values that parse
   * as JSON are scrubbed structurally (surrounding structure kept);
   * plain-string values are scrubbed as text. The setting's
   * `updated_by` is deliberately NOT touched here — that column is
   * handled by `anonymizeUpdatedBy`, so a scrub never rewrites
   * attribution it did not intend to. Returns the rows changed.
   */
  scrubValues(identifier: string, now = Date.now()): number {
    const rows = this.db
      .prepare('SELECT key, value FROM settings WHERE value LIKE ? ESCAPE ?')
      .all(`%${escapeLike(identifier)}%`, '\\') as { key: string; value: string }[];
    const update = this.db.prepare('UPDATE settings SET value = ?, updated_at = ? WHERE key = ?');
    let changed = 0;
    for (const row of rows) {
      let parsed: unknown;
      let rewritten: string;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        parsed = undefined;
      }
      if (parsed !== undefined && containsIdentifier(parsed, identifier)) {
        rewritten = JSON.stringify(scrubIdentifier(parsed, identifier, ANONYMIZED_ACTOR));
      } else if (row.value.includes(identifier)) {
        rewritten = row.value.split(identifier).join(ANONYMIZED_ACTOR);
      } else {
        continue;
      }
      update.run(rewritten, now, row.key);
      changed += 1;
    }
    return changed;
  }
}
