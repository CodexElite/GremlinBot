import type Database from 'better-sqlite3';

/**
 * Guild settings storage (`settings` table). This repository is dumb
 * storage only — it knows nothing about authorization: the settings
 * service is the single write path and enforces policy before any
 * call reaches here. Values are stored as raw strings; callers
 * interpret them. `updated_by` records the actor who last wrote the
 * key, for the audit trail.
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
}
