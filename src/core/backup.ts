import Database from 'better-sqlite3';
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
import { basename, dirname, join } from 'node:path';
import { backupDatabaseSync, checkIntegrity, openDatabase } from '../db/connection.js';
import type { Logger } from './logger.js';
import { BACKUP_PURGE_LOCK_FILENAME, FileLock } from './file-lock.js';
import { tombstoneLedgerState } from './tombstones.js';
import { DEPLOYMENT_PROTOCOL_CAPABILITY } from './deployment-protocol.js';

/**
 * Nightly WAL-safe backup (Spec §10, T1; Addendum R2 §A8, R2-008.3).
 *
 * The job must verify writability AND free space before writing, fail
 * loudly in the log and /status if either check fails, follow the WAL-safe
 * method (VACUUM INTO to a staging file, integrity check, then move into
 * the rotation of the last 7), and preserve the previous verified backup
 * on any failure.
 *
 * The outcome of the most recent run is persisted as a small nonsecret
 * JSON file (`backup-status.json`) — P0-R23: it lives BESIDE THE
 * DATABASE on the application's data volume, NOT in the backup
 * directory. A failed backup destination (unwritable/full) must not be
 * able to prevent the failure from being recorded, or /status would keep
 * showing the previous success. The status file holds filenames and
 * reason codes only — no absolute paths, no credentials, no database
 * content. Reading it distinguishes never-run (no file), corrupt (file
 * present but unusable) and unavailable (read error) from a recorded
 * outcome, so /status never presents a stale success as current.
 *
 * Scheduling is an operator/host concern, not a bot feature: the script
 * is invoked externally (cron / systemd timer / one-off container). There
 * is no in-bot backup scheduler and no in-bot restore command in Phase 0
 * (see docs/backup-and-restore.md for the phase boundaries).
 */

/** File holding the last run's outcome, stored beside the database. */
export const BACKUP_STATUS_FILENAME = 'backup-status.json';

/** Minimum free space required regardless of database size (10 MiB). */
export const MIN_FREE_SPACE_BYTES = 10 * 1024 * 1024;

/** Backups kept in rotation (Spec §7). */
export const BACKUP_RETENTION_COUNT = 7;

/** A backup is "still running" when the last successful run is at most this old (P1-26). */
export const BACKUP_STALL_MS = 48 * 60 * 60 * 1000;

/** Nonsecret reason codes for a failed backup run. */
export type BackupFailureReason =
  | 'backup-dir-not-writable'
  | 'free-space-check-failed'
  | 'insufficient-free-space'
  | 'integrity-check-failed'
  | 'source-db-missing'
  | 'source-db-open-failed'
  | 'backup-failed'
  /** A purge is mid-flight: the backup is deferred, not taken, so it cannot capture pre-purge data (P1-R23, D-P1-53). */
  | 'purge-in-progress'
  /** The tombstone ledger could not be read, so a mid-flight purge cannot be ruled out (P1-R23, D-P1-53). */
  | 'tombstone-unreadable'
  /** Another process holds the backup/purge exclusion lock — a purge,
   * another backup, or an external backup is inside its window
   * (P1-R23 follow-up, D-P1-56). The backup defers rather than
   * interleaving. */
  | 'backup-in-progress';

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

/**
 * What reading the status file found. `never-run` (no file), `corrupt`
 * (file present but unparseable or not a valid outcome) and `unavailable`
 * (the file could not be read at all) are distinct from a recorded
 * outcome — the caller must not treat any of them as a success.
 */
export type BackupStatusRead =
  | { state: 'ok'; outcome: BackupOutcome }
  | { state: 'never-run' }
  | { state: 'corrupt' }
  | { state: 'unavailable' };

/** Filesystem free-space probe, injectable so tests can fake a full disk. Mirrors the subset of `statfsSync` this module needs. */
export type StatfsFn = (path: string) => { bavail: number; bsize: number };

/** Injection points for `runBackup` — all optional, all defaulted to the production behaviour. Tests use them; production passes nothing. */
export interface BackupOptions {
  statfs?: StatfsFn;
  /** Injectable integrity check (production: PRAGMA integrity_check). */
  verify?: (db: Database.Database) => boolean;
  /** Injectable clock for tests. */
  now?: () => number;
  /**
   * Test-only hook, invoked after the early ledger check and
   * preflight, immediately before the exclusion lock is acquired.
   * It exists so a test can simulate a purge crashing in exactly
   * that window (write an unfinished tombstone entry, release the
   * lock) and prove the post-lock recheck below defers instead of
   * snapshotting. Production callers never set it.
   */
  onBeforeLock?: () => void;
}

/** Directory holding the status file: beside the database, on the data volume. */
export function backupStatusDir(dbPath: string): string {
  return dirname(dbPath);
}

function fileSizeIfExists(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** Best-effort removal: a cleanup error must never bypass failure reporting. */
function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Staging cleanup is best effort; the outcome is reported regardless.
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

/** What the preflight found. `ok: false` always carries a reason; sizes are null only when they could not be measured. */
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
  statusDir: string,
  outcome: BackupOutcome,
  logger?: Logger,
): boolean {
  try {
    mkdirSync(statusDir, { recursive: true });
    const tmp = join(statusDir, `${BACKUP_STATUS_FILENAME}.tmp`);
    const finalPath = join(statusDir, BACKUP_STATUS_FILENAME);
    writeFileSync(tmp, JSON.stringify(outcome));
    renameSync(tmp, finalPath);
    return true;
  } catch (error) {
    logger?.warn({ error }, 'could not write backup status file');
    return false;
  }
}

/**
 * Read the last-run outcome from the status directory (beside the
 * database). Never throws and never returns a bare null: the caller can
 * tell never-run, corrupt and unavailable apart, and must not present
 * any of them as a success.
 */
export function readBackupStatus(statusDir: string): BackupStatusRead {
  const statusPath = join(statusDir, BACKUP_STATUS_FILENAME);
  let raw: string;
  try {
    raw = readFileSync(statusPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { state: 'never-run' };
    return { state: 'unavailable' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return { state: 'corrupt' };
    const record = parsed as Record<string, unknown>;
    if (record['outcome'] !== 'success' && record['outcome'] !== 'failure') {
      return { state: 'corrupt' };
    }
    if (typeof record['at'] !== 'number') return { state: 'corrupt' };
    return {
      state: 'ok',
      outcome: {
        outcome: record['outcome'],
        at: record['at'],
        backupFile: typeof record['backupFile'] === 'string' ? record['backupFile'] : null,
        reason:
          typeof record['reason'] === 'string' ? (record['reason'] as BackupFailureReason) : null,
        dbBytes: typeof record['dbBytes'] === 'number' ? record['dbBytes'] : null,
        freeBytes: typeof record['freeBytes'] === 'number' ? record['freeBytes'] : null,
        requiredBytes: typeof record['requiredBytes'] === 'number' ? record['requiredBytes'] : null,
      },
    };
  } catch {
    return { state: 'corrupt' };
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

/**
 * What the backup directory holds (P1-R23, D-P1-53). `ok` means the
 * directory was read and the list is complete; `unknown` means it
 * could not be read at all — the caller must NOT treat that as "no
 * backups", because an unreadable directory cannot prove the absence
 * of a backup that could contain a deleted identifier. Callers that
 * used to read an empty list as "no backups" must handle `unknown`
 * explicitly.
 */
export interface BackupInventory {
  state: 'ok' | 'unknown';
  backups: Array<{ name: string; mtime: number }>;
  /** The read error, when the inventory is unknown. */
  error?: string;
}

/**
 * List backup files in a directory, newest first by modification
 * time. Exported for the purge service (Slice 5, P1-26): the
 * age-out date is computed from the newest backup that could
 * contain a deleted identifier, and from whether backups are still
 * running. A missing directory reads as an EMPTY inventory (no
 * backups exist there yet — the first backup creates it); any other
 * read failure is UNKNOWN, never empty.
 */
export function listBackups(backupDir: string): BackupInventory {
  let names: string[];
  try {
    names = readdirSync(backupDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { state: 'ok', backups: [] };
    return {
      state: 'unknown',
      backups: [],
      error: error instanceof Error ? error.message : 'unknown error',
    };
  }
  try {
    const backups = names
      .filter((name) => name.startsWith('saber-lounge-') && name.endsWith('.db'))
      .map((name) => ({ name, mtime: statSync(join(backupDir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    return { state: 'ok', backups };
  } catch (error) {
    return {
      state: 'unknown',
      backups: [],
      error: error instanceof Error ? error.message : 'unknown error',
    };
  }
}

/**
 * Whether the backup job itself is demonstrably healthy (P1-R23,
 * D-P1-53): the last recorded run succeeded recently. A recent
 * newest-backup mtime alone cannot prove the job is running — a
 * file can be recent because it was copied, not because the job
 * ran — so the age-out assurance reads the job's own status record
 * (`backup-status.json` beside the database), not just the files.
 * Never-run, corrupt, or unavailable status is NOT healthy.
 */
export function readBackupJobHealth(
  statusDir: string,
  now: number,
): { healthy: boolean; lastSuccessAt: number | null } {
  const read = readBackupStatus(statusDir);
  if (read.state !== 'ok') return { healthy: false, lastSuccessAt: null };
  if (read.outcome.outcome !== 'success') return { healthy: false, lastSuccessAt: null };
  return {
    healthy: now - read.outcome.at <= BACKUP_STALL_MS,
    lastSuccessAt: read.outcome.at,
  };
}

/**
 * Run one backup. Returns the outcome and persists it to the status file
 * beside the database (best effort — the data volume is writable whenever
 * the bot itself can run).
 *
 * Reporting cannot be bypassed: every failure path assigns `outcome` and
 * falls through to the single status write at the end. A missing source
 * database is a failure (`source-db-missing`) — the job never opens a
 * missing path, because better-sqlite3 would silently create an empty
 * database and the job would then "back up" nothing. A source that cannot
 * be opened is a failure (`source-db-open-failed`). Staging cleanup is
 * best effort (`removeQuietly`) and can never throw past the reporting.
 * On any failure the previous verified backups are left untouched;
 * rotation runs only after a successful integrity check, and a rotation
 * cleanup failure is logged as a warning without failing an otherwise
 * good backup. The snapshot-through-rename window is serialized
 * against purges by the backup/purge exclusion lock (P1-R23
 * follow-up, D-P1-56) — the ledger check before it is only an early
 * deferral, not the serialization — and the ledger is re-read after
 * the lock is acquired, so a purge that crashed after the early
 * check still defers instead of snapshotting (Issue #12 follow-up,
 * R23).
 *
 * Never throws for a backup failure; the caller decides the process exit
 * code from the returned outcome.
 */
export function runBackup(
  dbPath: string,
  backupDir: string,
  logger: Logger,
  options: BackupOptions = {},
): BackupOutcome {
  const now = options.now ?? Date.now;
  const verify = options.verify ?? ((db: Database.Database) => checkIntegrity(db));
  const statusDir = backupStatusDir(dbPath);

  const failure = (
    reason: BackupFailureReason,
    dbBytes: number | null,
    freeBytes: number | null,
    requiredBytes: number | null,
  ): BackupOutcome => ({
    outcome: 'failure',
    at: now(),
    backupFile: null,
    reason,
    dbBytes,
    freeBytes,
    requiredBytes,
  });

  // Never silently create an empty source DB if it is missing.
  if (!existsSync(dbPath)) {
    const outcome = failure('source-db-missing', null, null, null);
    logger.fatal(
      { dbFile: basename(dbPath) },
      'source database is missing; backup aborted without creating an empty database',
    );
    writeBackupStatus(statusDir, outcome, logger);
    return outcome;
  }

  // Backup/purge coordination (P1-R23, D-P1-53): a backup taken
  // while a purge is mid-flight could capture pre-purge data, so
  // the run defers instead of snapshotting. An unreadable tombstone
  // ledger cannot prove no purge is running, so it defers too —
  // fail closed, with a distinct reason code. The deferral is a
  // failure outcome (exit 1) so the operator's scheduler retries
  // it; the previous verified backups are untouched. This ledger
  // check is only a cheap early deferral with a specific reason —
  // it is NOT the serialization (a check-then-act race remains
  // between it and the snapshot). The lock below is the
  // serialization, and the recheck after it covers a purge that
  // started after this check and crashed before the lock was taken.
  const ledgerState = tombstoneLedgerState(statusDir);
  if (ledgerState === 'unfinished' || ledgerState === 'unknown') {
    const reason = ledgerState === 'unfinished' ? 'purge-in-progress' : 'tombstone-unreadable';
    const outcome = failure(reason, null, null, null);
    logger.fatal(
      { reason },
      'backup deferred: a deletion purge may be in flight or the tombstone ledger is unreadable',
    );
    writeBackupStatus(statusDir, outcome, logger);
    return outcome;
  }

  const preflight = checkPreflight(backupDir, dbPath, options.statfs);
  if (!preflight.ok) {
    const outcome = failure(
      preflight.reason ?? 'backup-failed',
      preflight.dbBytes,
      preflight.freeBytes,
      preflight.requiredBytes,
    );
    logger.fatal(
      {
        backupDir,
        reason: outcome.reason,
        freeBytes: outcome.freeBytes,
        requiredBytes: outcome.requiredBytes,
      },
      'backup preflight failed; backup aborted, previous backup preserved',
    );
    writeBackupStatus(statusDir, outcome, logger);
    return outcome;
  }

  // Cross-process exclusion (P1-R23 follow-up, D-P1-56): the
  // ledger check above is a TOCTOU preflight — a purge could start
  // after it and still be mid-flight when VACUUM INTO snapshots
  // pre-purge rows, and the purge's completion snapshot could miss
  // a backup that renames into place after it. The lock is the
  // serialization: it is held from before the snapshot through the
  // final rename, and a purge holds the same lock from before its
  // inventory capture through its completion snapshot, so the two
  // windows can never overlap. The lock file lives beside the
  // database (the status dir) — the same path the purge service
  // locks — and is never unlinked, so every process contends on
  // the same inode. Rotation runs after release: deleting an old
  // file after the rename cannot resurrect deleted data in a
  // purge's snapshot (a file the snapshot lists and rotation then
  // deletes reads as "gone", i.e. verified).
  //
  // Test-only hook: a purge crashing between the early check and
  // the lock acquisition is simulated by writing an unfinished
  // entry here (see `BackupOptions.onBeforeLock`).
  options.onBeforeLock?.();
  const backupPurgeLock = new FileLock(join(statusDir, BACKUP_PURGE_LOCK_FILENAME));
  let lockHeld: boolean;
  try {
    lockHeld = backupPurgeLock.tryAcquire();
  } catch (error) {
    // flock unrunnable: fail closed — a backup taken without the
    // exclusion could interleave with a purge.
    const outcome = failure(
      'backup-failed',
      preflight.dbBytes,
      preflight.freeBytes,
      preflight.requiredBytes,
    );
    logger.fatal({ error }, 'backup/purge exclusion lock could not be taken; backup aborted');
    writeBackupStatus(statusDir, outcome, logger);
    return outcome;
  }
  if (!lockHeld) {
    // Another process holds the exclusion — a purge, another
    // backup, or an external backup is inside its window. Re-read
    // the ledger for the specific reason: a mid-flight purge is
    // reported as one, anything else as a held lock.
    const state = tombstoneLedgerState(statusDir);
    const reason =
      state === 'unfinished'
        ? 'purge-in-progress'
        : state === 'unknown'
          ? 'tombstone-unreadable'
          : 'backup-in-progress';
    const outcome = failure(
      reason,
      preflight.dbBytes,
      preflight.freeBytes,
      preflight.requiredBytes,
    );
    logger.fatal(
      { reason },
      'backup deferred: the backup/purge exclusion lock is held by another process',
    );
    writeBackupStatus(statusDir, outcome, logger);
    return outcome;
  }

  // Post-lock recheck (Issue #12 follow-up, R23): the early check
  // above is a preflight, and the lock is the serialization — but
  // the lock alone does not cover a purge that already crashed. A
  // purge can start after the early check, write an unfinished
  // entry, and crash (the kernel releases its lock on death),
  // leaving an unfinished ledger behind; this backup then acquires
  // the free lock and would snapshot pre-purge rows if it trusted
  // the early check. So the ledger is re-read AFTER the lock is
  // held and BEFORE the snapshot: an unfinished or unknown ledger
  // releases the lock and defers, with the same reasons as the
  // early check. A purge still running holds the lock, so it can
  // never be the one that left the ledger in this state.
  const rechecked = tombstoneLedgerState(statusDir);
  if (rechecked === 'unfinished' || rechecked === 'unknown') {
    const reason = rechecked === 'unfinished' ? 'purge-in-progress' : 'tombstone-unreadable';
    backupPurgeLock.release();
    const outcome = failure(
      reason,
      preflight.dbBytes,
      preflight.freeBytes,
      preflight.requiredBytes,
    );
    logger.fatal(
      { reason },
      'backup deferred: the tombstone ledger changed after the early check; a deletion purge may be in flight or the ledger is unreadable',
    );
    writeBackupStatus(statusDir, outcome, logger);
    return outcome;
  }

  // Single exit: every path below assigns `outcome`; the status write at
  // the end cannot be bypassed by an open, staging, or cleanup error.
  let outcome: BackupOutcome;
  let staging = '';
  try {
    const db = openDatabase(dbPath, logger);
    try {
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
      staging = join(backupDir, `saber-lounge-${stamp}.db.tmp`);
      const finalPath = join(backupDir, `saber-lounge-${stamp}.db`);
      backupDatabaseSync(db, staging);
      const staged = new Database(staging, { fileMustExist: true });
      let intact: boolean;
      try {
        staged.pragma(`user_version = ${DEPLOYMENT_PROTOCOL_CAPABILITY}`);
        intact =
          (staged.pragma('user_version', { simple: true }) as number) ===
            DEPLOYMENT_PROTOCOL_CAPABILITY && verify(staged);
      } finally {
        staged.close();
      }
      if (!intact) {
        outcome = failure(
          'integrity-check-failed',
          preflight.dbBytes,
          preflight.freeBytes,
          preflight.requiredBytes,
        );
        logger.fatal({ staging }, 'backup integrity check failed; keeping previous backup');
      } else {
        renameSync(staging, finalPath);
        staging = ''; // Renamed: nothing left to clean up.
        logger.info({ backupFile: basename(finalPath) }, 'backup complete');

        // Release the exclusion now that the snapshot is finalized:
        // rotation only deletes already-finalized files, and a
        // purge snapshotting after this point either sees the new
        // file or sees it gone — both correct.
        backupPurgeLock.release();
        lockHeld = false;

        // Rotation: keep the last 7 (Spec §7). Runs only on success, and
        // a cleanup failure here must not fail an otherwise good backup.
        // An unreadable inventory is never treated as empty: rotation
        // deletes nothing it cannot list (P1-R23).
        const inventory = listBackups(backupDir);
        if (inventory.state === 'unknown') {
          logger.warn('backup inventory unreadable; rotation skipped, no old backup deleted');
        } else {
          for (const old of inventory.backups.slice(BACKUP_RETENTION_COUNT)) {
            try {
              rmSync(join(backupDir, old.name), { force: true });
              logger.info({ file: old.name }, 'rotated old backup');
            } catch (error) {
              logger.warn({ file: old.name, error }, 'could not rotate old backup');
            }
          }
        }

        outcome = {
          outcome: 'success',
          at: now(),
          backupFile: basename(finalPath),
          reason: null,
          dbBytes: preflight.dbBytes,
          freeBytes: preflight.freeBytes,
          requiredBytes: preflight.requiredBytes,
        };
      }
    } catch (error) {
      outcome = failure(
        'backup-failed',
        preflight.dbBytes,
        preflight.freeBytes,
        preflight.requiredBytes,
      );
      logger.fatal({ error }, 'backup failed; keeping previous backup');
    } finally {
      try {
        db.close();
      } catch {
        // A close error must not bypass failure reporting.
      }
    }
  } catch (error) {
    // openDatabase itself failed (corrupt header, permissions, ...).
    outcome = failure(
      'source-db-open-failed',
      preflight.dbBytes,
      preflight.freeBytes,
      preflight.requiredBytes,
    );
    logger.fatal({ error }, 'source database could not be opened; backup aborted');
  }
  if (staging !== '') removeQuietly(staging);
  // Every failure path above leaves the lock held; release it here
  // so a failed run cannot block the next backup or purge. The
  // success path already released it after the rename.
  if (lockHeld) backupPurgeLock.release();
  writeBackupStatus(statusDir, outcome, logger);
  return outcome;
}

/** True when the status file exists beside the database. */
export function backupStatusExists(dbPath: string): boolean {
  return existsSync(join(backupStatusDir(dbPath), BACKUP_STATUS_FILENAME));
}
