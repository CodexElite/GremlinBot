import type Database from 'better-sqlite3';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { backupDatabaseSync, checkIntegrity, openDatabase } from '../db/connection.js';
import type { Logger } from './logger.js';

/**
 * Nightly WAL-safe backup (Spec §10, T1; Addendum R2 §A8, R2-008.3).
 *
 * The job must verify writability AND free space before writing, fail
 * loudly in the log and /status if either check fails, follow the WAL-safe
 * method (VACUUM INTO to a staging file, integrity check, then move into
 * the rotation of the last 7), and preserve the previous verified backup
 * on any failure. The outcome of the most recent run is persisted as a
 * small nonsecret JSON file (`backup-status.json`) in the backup
 * directory, which the bot reads for /status (P0-R21). The status file
 * holds filenames and reason codes only — no absolute paths, no
 * credentials, no database content.
 *
 * Scheduling is an operator/host concern, not a bot feature: the script
 * is invoked externally (cron / systemd timer / one-off container). There
 * is no in-bot backup scheduler and no in-bot restore command in Phase 0
 * (see docs/backup-and-restore.md for the phase boundaries).
 */

/** File in the backup directory holding the last run's outcome. */
export const BACKUP_STATUS_FILENAME = 'backup-status.json';

/** Minimum free space required regardless of database size (10 MiB). */
export const MIN_FREE_SPACE_BYTES = 10 * 1024 * 1024;

/** Backups kept in rotation (Spec §7). */
export const BACKUP_RETENTION_COUNT = 7;

/** Nonsecret reason codes for a failed backup run. */
export type BackupFailureReason =
  | 'backup-dir-not-writable'
  | 'free-space-check-failed'
  | 'insufficient-free-space'
  | 'integrity-check-failed'
  | 'backup-failed';

/** Durable, nonsecret record of one backup run. */
export interface BackupOutcome {
  outcome: 'success' | 'failure';
  /** UTC epoch ms of the run. */
  at: number;
  /** Backup filename only (never a path) when one was produced. */
  backupFile: string | null;
  /** Failure reason code, or null on success. */
  reason: BackupFailureReason | null;
  /** Database file size in bytes at preflight, or null if unknown. */
  dbBytes: number | null;
  /** Free bytes in the backup directory at preflight, or null if unknown. */
  freeBytes: number | null;
  /** Free bytes required by the preflight, or null if unknown. */
  requiredBytes: number | null;
}

export type StatfsFn = (path: string) => { bavail: number; bsize: number };

export interface BackupOptions {
  statfs?: StatfsFn;
  /** Injectable integrity check (production: PRAGMA integrity_check). */
  verify?: (db: Database.Database) => boolean;
  /** Injectable clock for tests. */
  now?: () => number;
}

function fileSizeIfExists(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * Free space a backup needs: room for the staging copy plus the final
 * file (both exist briefly around the rename), with a 10 MiB floor so a
 * tiny database on a nearly-full volume still fails loudly instead of
 * writing a torn backup.
 */
export function requiredFreeSpace(dbBytes: number, walBytes: number): number {
  return Math.max(2 * (dbBytes + walBytes), MIN_FREE_SPACE_BYTES);
}

export interface PreflightResult {
  ok: boolean;
  reason?: BackupFailureReason;
  dbBytes: number | null;
  freeBytes: number | null;
  requiredBytes: number | null;
}

/**
 * Safe preflight (R2-008.3): the backup directory must exist and be
 * writable, and must hold enough free space for the backup. Fail-closed:
 * any check that cannot be performed is a failure, not a skip.
 */
export function checkPreflight(
  backupDir: string,
  dbPath: string,
  statfs: StatfsFn = statfsSync,
): PreflightResult {
  const dbBytes = fileSizeIfExists(dbPath);
  const walBytes = fileSizeIfExists(`${dbPath}-wal`);
  const requiredBytes = requiredFreeSpace(dbBytes, walBytes);

  try {
    mkdirSync(backupDir, { recursive: true });
  } catch {
    return {
      ok: false,
      reason: 'backup-dir-not-writable',
      dbBytes,
      freeBytes: null,
      requiredBytes,
    };
  }

  // Writability probe before writing anything real.
  const probe = join(backupDir, '.write-test');
  try {
    writeFileSync(probe, 'ok');
    rmSync(probe, { force: true });
  } catch {
    return {
      ok: false,
      reason: 'backup-dir-not-writable',
      dbBytes,
      freeBytes: null,
      requiredBytes,
    };
  }

  let freeBytes: number;
  try {
    const stats = statfs(backupDir);
    freeBytes = stats.bavail * stats.bsize;
  } catch {
    return {
      ok: false,
      reason: 'free-space-check-failed',
      dbBytes,
      freeBytes: null,
      requiredBytes,
    };
  }
  if (freeBytes < requiredBytes) {
    return { ok: false, reason: 'insufficient-free-space', dbBytes, freeBytes, requiredBytes };
  }
  return { ok: true, dbBytes, freeBytes, requiredBytes };
}

/** Atomically write the last-run outcome; best effort, never throws. */
export function writeBackupStatus(
  backupDir: string,
  outcome: BackupOutcome,
  logger?: Logger,
): boolean {
  try {
    const tmp = join(backupDir, `${BACKUP_STATUS_FILENAME}.tmp`);
    const finalPath = join(backupDir, BACKUP_STATUS_FILENAME);
    writeFileSync(tmp, JSON.stringify(outcome));
    renameSync(tmp, finalPath);
    return true;
  } catch (error) {
    logger?.warn({ error }, 'could not write backup status file');
    return false;
  }
}

/**
 * Read the last-run outcome. Returns null when there is no status file,
 * it is corrupt, or it is not a shape we recognise — the bot must never
 * crash /status on a bad status file, it reports "none yet" instead.
 */
export function readBackupStatus(backupDir: string): BackupOutcome | null {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(backupDir, BACKUP_STATUS_FILENAME), 'utf8'),
    );
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (record['outcome'] !== 'success' && record['outcome'] !== 'failure') return null;
    if (typeof record['at'] !== 'number') return null;
    return {
      outcome: record['outcome'],
      at: record['at'],
      backupFile: typeof record['backupFile'] === 'string' ? record['backupFile'] : null,
      reason:
        typeof record['reason'] === 'string' ? (record['reason'] as BackupFailureReason) : null,
      dbBytes: typeof record['dbBytes'] === 'number' ? record['dbBytes'] : null,
      freeBytes: typeof record['freeBytes'] === 'number' ? record['freeBytes'] : null,
      requiredBytes: typeof record['requiredBytes'] === 'number' ? record['requiredBytes'] : null,
    };
  } catch {
    return null;
  }
}

/** PRAGMA integrity_check on a backup file; the file is closed either way. */
export function verifyBackupFile(path: string, logger: Logger): boolean {
  try {
    const staged = openDatabase(path, logger);
    try {
      return checkIntegrity(staged);
    } finally {
      staged.close();
    }
  } catch {
    // A backup file that cannot even be opened or read is not intact.
    return false;
  }
}

function listBackups(backupDir: string): Array<{ name: string; mtime: number }> {
  return readdirSync(backupDir)
    .filter((name) => name.startsWith('saber-lounge-') && name.endsWith('.db'))
    .map((name) => ({ name, mtime: statSync(join(backupDir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
}

/**
 * Run one backup. Returns the outcome and persists it (best effort).
 * On any failure the staging file is removed and the previous verified
 * backups are left untouched — rotation runs only after a successful
 * integrity check. Never throws for a backup failure; the caller decides
 * the process exit code from the returned outcome.
 */
export function runBackup(
  dbPath: string,
  backupDir: string,
  logger: Logger,
  options: BackupOptions = {},
): BackupOutcome {
  const now = options.now ?? Date.now;
  const verify = options.verify ?? ((db: Database.Database) => checkIntegrity(db));

  const preflight = checkPreflight(backupDir, dbPath, options.statfs);
  if (!preflight.ok) {
    const outcome: BackupOutcome = {
      outcome: 'failure',
      at: now(),
      backupFile: null,
      reason: preflight.reason ?? 'backup-failed',
      dbBytes: preflight.dbBytes,
      freeBytes: preflight.freeBytes,
      requiredBytes: preflight.requiredBytes,
    };
    logger.fatal(
      {
        backupDir,
        reason: outcome.reason,
        freeBytes: outcome.freeBytes,
        requiredBytes: outcome.requiredBytes,
      },
      'backup preflight failed; backup aborted, previous backup preserved',
    );
    writeBackupStatus(backupDir, outcome, logger);
    return outcome;
  }

  const db = openDatabase(dbPath, logger);
  try {
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
    const staging = join(backupDir, `saber-lounge-${stamp}.db.tmp`);
    const finalPath = join(backupDir, `saber-lounge-${stamp}.db`);
    try {
      backupDatabaseSync(db, staging);
      const staged = openDatabase(staging, logger);
      let intact: boolean;
      try {
        intact = verify(staged);
      } finally {
        staged.close();
      }
      if (!intact) {
        rmSync(staging, { force: true });
        const outcome: BackupOutcome = {
          outcome: 'failure',
          at: now(),
          backupFile: null,
          reason: 'integrity-check-failed',
          dbBytes: preflight.dbBytes,
          freeBytes: preflight.freeBytes,
          requiredBytes: preflight.requiredBytes,
        };
        logger.fatal({ staging }, 'backup integrity check failed; keeping previous backup');
        writeBackupStatus(backupDir, outcome, logger);
        return outcome;
      }
      renameSync(staging, finalPath);
      logger.info({ backupFile: basename(finalPath) }, 'backup complete');

      // Rotation: keep the last 7 (Spec §7). Runs only on success.
      for (const old of listBackups(backupDir).slice(BACKUP_RETENTION_COUNT)) {
        rmSync(join(backupDir, old.name), { force: true });
        logger.info({ file: old.name }, 'rotated old backup');
      }

      const outcome: BackupOutcome = {
        outcome: 'success',
        at: now(),
        backupFile: basename(finalPath),
        reason: null,
        dbBytes: preflight.dbBytes,
        freeBytes: preflight.freeBytes,
        requiredBytes: preflight.requiredBytes,
      };
      writeBackupStatus(backupDir, outcome, logger);
      return outcome;
    } catch (error) {
      rmSync(staging, { force: true });
      const outcome: BackupOutcome = {
        outcome: 'failure',
        at: now(),
        backupFile: null,
        reason: 'backup-failed',
        dbBytes: preflight.dbBytes,
        freeBytes: preflight.freeBytes,
        requiredBytes: preflight.requiredBytes,
      };
      logger.fatal({ error }, 'backup failed; keeping previous backup');
      writeBackupStatus(backupDir, outcome, logger);
      return outcome;
    }
  } finally {
    db.close();
  }
}

/** True when the status file exists in the backup directory. */
export function backupStatusExists(backupDir: string): boolean {
  return existsSync(join(backupDir, BACKUP_STATUS_FILENAME));
}
