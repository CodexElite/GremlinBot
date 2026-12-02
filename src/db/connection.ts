import Database from 'better-sqlite3';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Logger } from '../core/logger.js';

/**
 * SQLite connection setup and the two WAL-safe primitives (Spec §10).
 * Every database the bot opens goes through `openDatabase`: WAL mode,
 * foreign keys on, 5 s busy timeout. Timestamps are UTC epoch ms by
 * schema convention — nothing here enforces that; repositories write
 * them. Raw file copies of a live WAL database are prohibited, so
 * backups use `VACUUM INTO` (`backupDatabaseSync`) and are verified
 * with `checkIntegrity`, never a file copy.
 */

/** Open (creating parent dirs as needed) a SQLite database: WAL mode, foreign keys on, 5 s busy timeout. */
export function openDatabase(dbPath: string, logger: Logger): Database.Database {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  logger.info(
    { dbPath, journalMode: String(db.pragma('journal_mode', { simple: true })) },
    'database opened',
  );
  return db;
}

/**
 * WAL-safe backup (Spec §10, T1). Raw file copies of a live WAL database are
 * prohibited — committed data may live only in the -wal file. This uses
 * `VACUUM INTO`, one of the two permitted methods (the other is the SQLite
 * Online Backup API, `.backup`). It produces one consistent, self-contained
 * file while the bot keeps running. The destination is removed first because
 * VACUUM INTO refuses to overwrite an existing file.
 */
export function backupDatabaseSync(db: Database.Database, destinationPath: string): void {
  mkdirSync(dirname(destinationPath), { recursive: true });
  rmSync(destinationPath, { force: true });
  db.exec(`VACUUM INTO '${destinationPath.replace(/'/g, "''")}'`);
}

/** PRAGMA integrity_check on a database. Returns true only when SQLite reports `ok`. */
export function checkIntegrity(db: Database.Database): boolean {
  const row = db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
  return row.integrity_check === 'ok';
}

/** Liveness probe: true when the database answers `SELECT 1`. Used by the health signal — it proves the connection works, not that the data is intact (see `checkIntegrity`). */
export function selectOne(db: Database.Database): boolean {
  const row = db.prepare('SELECT 1 AS ok').get() as { ok: number };
  return row.ok === 1;
}
