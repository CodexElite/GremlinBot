/**
 * Migration runner. Migrations are numbered, forward-only, and applied
 * in order at startup; each runs in its own transaction and is
 * recorded in `schema_migrations` only when it completes, so a
 * half-applied migration never looks applied. Never edit a shipped
 * migration — later changes are new migrations. A WAL-safe backup
 * must be taken before migrating in production (Spec §10); that is
 * the deploy procedure's job, not this runner's.
 */
import type Database from 'better-sqlite3';
import { MIGRATION_001_SQL } from './001_initial.js';
import type { Logger } from '../../core/logger.js';

/** One numbered, forward-only migration: its version, its name, and the SQL it applies. Versions are never reused and applied migrations are never edited. */
export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/** Numbered, forward-only migrations. Never edit 001 after it ships. */
export const MIGRATIONS: Migration[] = [
  { version: 1, name: '001_initial', sql: MIGRATION_001_SQL },
];

const MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);`;

/** Versions already applied, in order. Creates the tracking table if it does not exist yet, so a fresh database reports an empty list. */
export function appliedVersions(db: Database.Database): number[] {
  db.exec(MIGRATIONS_TABLE_SQL);
  const rows = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{
    version: number;
  }>;
  return rows.map((row) => row.version);
}

/** Apply any pending migrations in order, each in its own transaction.
 * A WAL-safe backup must be taken before this runs in production (Spec §10);
 * that is the deploy procedure's job, enforced by the backup script/runbook. */
export function migrate(db: Database.Database, logger: Logger): number[] {
  const applied = new Set(appliedVersions(db));
  const newlyApplied: number[] = [];
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    logger.info({ version: migration.version, name: migration.name }, 'applying migration');
    const run = db.transaction(() => {
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        Date.now(),
      );
    });
    run();
    newlyApplied.push(migration.version);
  }
  return newlyApplied;
}
