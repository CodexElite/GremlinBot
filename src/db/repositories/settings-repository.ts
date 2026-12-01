import type Database from 'better-sqlite3';

export interface SettingsRow {
  key: string;
  value: string;
  updated_at: number;
  updated_by: string;
}

export class SettingsRepository {
  constructor(private readonly db: Database.Database) {}

  get(key: string): SettingsRow | undefined {
    return this.db.prepare('SELECT * FROM settings WHERE key = ?').get(key) as
      | SettingsRow
      | undefined;
  }

  upsert(key: string, value: string, updatedBy: string, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value,
           updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .run(key, value, now, updatedBy);
  }

  list(): SettingsRow[] {
    return this.db.prepare('SELECT * FROM settings ORDER BY key').all() as SettingsRow[];
  }
}
