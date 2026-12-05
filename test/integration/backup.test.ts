import Database from 'better-sqlite3';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrations/index.js';
import { checkIntegrity, openDatabase } from '../../src/db/connection.js';
import {
  BACKUP_STATUS_FILENAME,
  checkPreflight,
  readBackupStatus,
  requiredFreeSpace,
  runBackup,
  verifyBackupFile,
  writeBackupStatus,
  type BackupOutcome,
} from '../../src/core/backup.js';
import { formatStatus, type BotStatus } from '../../src/discord/client.js';
import { holdLockFromChild, releaseLockChild, testLogger, waitUntilLockHeld } from '../helpers.js';
import { BACKUP_PURGE_LOCK_FILENAME } from '../../src/core/file-lock.js';
import { loadTombstoneKeys, TombstoneStore } from '../../src/core/tombstones.js';
import { DEPLOYMENT_PROTOCOL_CAPABILITY } from '../../src/core/deployment-protocol.js';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'gremlin-backup-test-'));
}

/** A small real file database with rows, so backup/restore can be compared. */
function buildSourceDb(dir: string): { dbPath: string; settingsRows: number } {
  const dbPath = join(dir, 'source.db');
  const db = openDatabase(dbPath, testLogger);
  migrate(db, testLogger);
  db.prepare(
    "INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('branding.name', '\"Saber Lounge\"', 0, '333333333333333333')",
  ).run();
  db.prepare(
    "INSERT INTO schedule_slots (weekday, local_time, title, created_at, updated_at) VALUES (0, '19:00', 'Mon stream', 0, 0)",
  ).run();
  const settingsRows = (db.prepare('SELECT COUNT(*) AS n FROM settings').get() as { n: number }).n;
  db.close();
  return { dbPath, settingsRows };
}

function seedBackup(backupDir: string, name: string, mtimeMs: number): string {
  const path = join(backupDir, name);
  writeFileSync(path, 'seeded-backup');
  const at = new Date(mtimeMs);
  // Set mtime so rotation ordering is deterministic.
  utimesSync(path, at, at);
  return path;
}

function listBackupFiles(backupDir: string): string[] {
  return readdirSync(backupDir)
    .filter((name) => name.startsWith('saber-lounge-') && name.endsWith('.db'))
    .sort();
}

const BASE_STATUS: BotStatus = {
  instanceId: 'test-instance',
  startedAt: Date.now() - 30_000,
  discordConnected: true,
  lockOwned: true,
  lockEpoch: 1,
  lastDashboardUpdate: null,
  lastEventReceived: null,
  lastBackup: { state: 'never-run' },
  dashboardJobs: { pending: 0, needsReview: 0, dead: 0 },
  dashboardDiagnostics: [],
  // Slice 5: keyed store, no deletions recorded yet.
  tombstones: {
    keyState: 'ok',
    fileState: 'missing',
    unfinished: 0,
    unverifiable: 0,
    restorePending: false,
    degraded: false,
  },
};

describe('backup preflight (P0-R21, R2-008.3)', () => {
  it('passes on a writable directory with enough free space', () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    const result = checkPreflight(backupDir, dbPath);
    expect(result.ok).toBe(true);
    expect(result.freeBytes).toBeGreaterThan(0);
    expect(result.requiredBytes).toBeGreaterThan(0);
    expect(result.freeBytes).toBeGreaterThanOrEqual(result.requiredBytes ?? 0);
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails closed when the backup directory cannot be created (path is a file)', () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    // The backup "directory" is an existing file: mkdir cannot create it.
    // (A chmod-based unwritable test would not prove anything here — the
    // test runner may run as root, which bypasses permission bits.)
    const filePath = join(dir, 'not-a-directory');
    writeFileSync(filePath, 'x');
    const result = checkPreflight(filePath, dbPath);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('backup-dir-not-writable');
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails on insufficient free space (injected statfs)', () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    const result = checkPreflight(backupDir, dbPath, () => ({ bavail: 1, bsize: 4096 }));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('insufficient-free-space');
    expect(result.freeBytes).toBe(4096);
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails closed when free space cannot be determined (statfs throws)', () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    const result = checkPreflight(backupDir, dbPath, () => {
      throw new Error('statfs unavailable');
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('free-space-check-failed');
    rmSync(dir, { recursive: true, force: true });
  });

  it('requires twice the database+WAL size, with a 10 MiB floor', () => {
    expect(requiredFreeSpace(0, 0)).toBe(10 * 1024 * 1024);
    expect(requiredFreeSpace(1024, 0)).toBe(10 * 1024 * 1024);
    expect(requiredFreeSpace(8 * 1024 * 1024, 0)).toBe(16 * 1024 * 1024);
    expect(requiredFreeSpace(1024, 2048)).toBe(10 * 1024 * 1024);
  });
});

describe('backup run, integrity, rotation and preservation (P0-R21)', () => {
  it('produces a WAL-safe backup whose contents match the source, and writes a success status', () => {
    const dir = tempDir();
    const { dbPath, settingsRows } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    const outcome = runBackup(dbPath, backupDir, testLogger);
    expect(outcome.outcome).toBe('success');
    expect(outcome.reason).toBeNull();
    expect(outcome.backupFile).toMatch(/^saber-lounge-.*\.db$/);
    expect(outcome.backupFile).not.toContain('/');
    const files = listBackupFiles(backupDir);
    expect(files).toHaveLength(1);
    const backupPath = join(backupDir, files[0] as string);
    const protocolDb = new Database(backupPath, { readonly: true, fileMustExist: true });
    expect(protocolDb.pragma('user_version', { simple: true })).toBe(
      DEPLOYMENT_PROTOCOL_CAPABILITY,
    );
    protocolDb.close();
    const restored = openDatabase(backupPath, testLogger);
    expect(checkIntegrity(restored)).toBe(true);
    const rows = (restored.prepare('SELECT COUNT(*) AS n FROM settings').get() as { n: number }).n;
    expect(rows).toBe(settingsRows);
    restored.close();
    // No staging file left behind.
    expect(readdirSync(backupDir).some((name) => name.endsWith('.tmp'))).toBe(false);
    // Durable status lives beside the database (P0-R23), not in the
    // backup directory: success, filename only, no absolute path anywhere.
    const status = readBackupStatus(dir);
    expect(status.state).toBe('ok');
    if (status.state !== 'ok') throw new Error('unreachable');
    expect(status.outcome.outcome).toBe('success');
    expect(status.outcome.backupFile).toBe(files[0]);
    expect(JSON.stringify(status)).not.toContain(dir);
    rmSync(dir, { recursive: true, force: true });
  });

  it('restores into a clean directory: integrity passes and row counts match (Spec §9 restore drill)', () => {
    const dir = tempDir();
    const { dbPath, settingsRows } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    const outcome = runBackup(dbPath, backupDir, testLogger);
    expect(outcome.outcome).toBe('success');
    const backupPath = join(backupDir, outcome.backupFile as string);
    // Restore = copy the backup file into a clean directory and open it.
    const restoreDir = join(dir, 'restored');
    mkdirSync(restoreDir, { recursive: true });
    const restoredPath = join(restoreDir, 'saber-lounge.db');
    copyFileSync(backupPath, restoredPath);
    const restored = openDatabase(restoredPath, testLogger);
    expect(checkIntegrity(restored)).toBe(true);
    expect((restored.prepare('SELECT COUNT(*) AS n FROM settings').get() as { n: number }).n).toBe(
      settingsRows,
    );
    expect(
      (restored.prepare('SELECT COUNT(*) AS n FROM schedule_slots').get() as { n: number }).n,
    ).toBe(1);
    restored.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('integrity failure keeps the previous verified backup, removes staging, and records failure', () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const previous = seedBackup(backupDir, 'saber-lounge-2026-01-01.db', 1_700_000_000_000);
    const outcome = runBackup(dbPath, backupDir, testLogger, { verify: () => false });
    expect(outcome.outcome).toBe('failure');
    expect(outcome.reason).toBe('integrity-check-failed');
    expect(existsSync(previous)).toBe(true);
    expect(listBackupFiles(backupDir)).toEqual(['saber-lounge-2026-01-01.db']);
    expect(readdirSync(backupDir).some((name) => name.endsWith('.tmp'))).toBe(false);
    const status = readBackupStatus(dir);
    expect(status.state).toBe('ok');
    if (status.state !== 'ok') throw new Error('unreachable');
    expect(status.outcome.outcome).toBe('failure');
    expect(status.outcome.reason).toBe('integrity-check-failed');
    rmSync(dir, { recursive: true, force: true });
  });

  it('preflight failure preserves the previous backup and writes a failure status', () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const previous = seedBackup(backupDir, 'saber-lounge-2026-01-01.db', 1_700_000_000_000);
    const outcome = runBackup(dbPath, backupDir, testLogger, {
      statfs: () => ({ bavail: 1, bsize: 4096 }),
    });
    expect(outcome.outcome).toBe('failure');
    expect(outcome.reason).toBe('insufficient-free-space');
    expect(existsSync(previous)).toBe(true);
    expect(listBackupFiles(backupDir)).toEqual(['saber-lounge-2026-01-01.db']);
    const status = readBackupStatus(dir);
    expect(status.state).toBe('ok');
    if (status.state !== 'ok') throw new Error('unreachable');
    expect(status.outcome.outcome).toBe('failure');
    expect(status.outcome.reason).toBe('insufficient-free-space');
    rmSync(dir, { recursive: true, force: true });
  });

  it('rotation keeps the last 7 backups and drops older ones', () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const base = 1_700_000_000_000;
    for (let i = 0; i < 9; i++) {
      seedBackup(backupDir, `saber-lounge-2026-01-0${i + 1}.db`, base + i * 86_400_000);
    }
    const outcome = runBackup(dbPath, backupDir, testLogger);
    expect(outcome.outcome).toBe('success');
    const remaining = listBackupFiles(backupDir);
    expect(remaining).toHaveLength(7);
    expect(remaining).toContain(outcome.backupFile as string);
    // The two oldest seeded backups are gone.
    expect(remaining).not.toContain('saber-lounge-2026-01-01.db');
    expect(remaining).not.toContain('saber-lounge-2026-01-02.db');
    rmSync(dir, { recursive: true, force: true });
  });

  it('verifyBackupFile rejects a corrupt file instead of throwing', () => {
    const dir = tempDir();
    const garbage = join(dir, 'garbage.db');
    writeFileSync(garbage, 'this is not a sqlite database');
    // A garbage file has no valid SQLite header: integrity_check throws
    // inside better-sqlite3, and verifyBackupFile must surface that as
    // false, not throw.
    expect(verifyBackupFile(garbage, testLogger)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('backup status file (P0-R21, P0-R23)', () => {
  it('round-trips through write/read and is nonsecret', () => {
    const dir = tempDir();
    const statusDir = join(dir, 'data');
    mkdirSync(statusDir, { recursive: true });
    const outcome: BackupOutcome = {
      outcome: 'success',
      at: 1_790_000_000_000,
      backupFile: 'saber-lounge-2026-12-02.db',
      reason: null,
      dbBytes: 12345,
      freeBytes: 999_999_999,
      requiredBytes: 10 * 1024 * 1024,
    };
    expect(writeBackupStatus(statusDir, outcome, testLogger)).toBe(true);
    expect(readBackupStatus(statusDir)).toEqual({ state: 'ok', outcome });
    expect(existsSync(join(statusDir, BACKUP_STATUS_FILENAME))).toBe(true);
    // No absolute path, no secret material in the persisted file.
    expect(readFileSync(join(statusDir, BACKUP_STATUS_FILENAME), 'utf8')).not.toContain(dir);
    rmSync(dir, { recursive: true, force: true });
  });

  it('distinguishes never-run, corrupt and unavailable from a recorded outcome', () => {
    const dir = tempDir();
    const statusDir = join(dir, 'data');
    mkdirSync(statusDir, { recursive: true });
    // No file at all: never run.
    expect(readBackupStatus(statusDir)).toEqual({ state: 'never-run' });
    // File present but unparseable: corrupt.
    writeFileSync(join(statusDir, BACKUP_STATUS_FILENAME), '{not json');
    expect(readBackupStatus(statusDir)).toEqual({ state: 'corrupt' });
    // File parses but is not a valid outcome: corrupt.
    writeFileSync(join(statusDir, BACKUP_STATUS_FILENAME), '{"outcome":"maybe","at":1}');
    expect(readBackupStatus(statusDir)).toEqual({ state: 'corrupt' });
    // File cannot be read at all (here: a directory in place of the
    // file, so the read fails with EISDIR, not ENOENT): unavailable.
    rmSync(join(statusDir, BACKUP_STATUS_FILENAME), { force: true });
    mkdirSync(join(statusDir, BACKUP_STATUS_FILENAME), { recursive: true });
    expect(readBackupStatus(statusDir)).toEqual({ state: 'unavailable' });
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('backup failure reporting survives destination failure (P0-R23)', () => {
  it('a failed destination still records the failure on the data volume', () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    // The backup "directory" is an existing file: preflight fails, and
    // no status file could possibly be written there. The status lives
    // beside the database, which is independently writable.
    const filePath = join(dir, 'not-a-directory');
    writeFileSync(filePath, 'x');
    const outcome = runBackup(dbPath, filePath, testLogger);
    expect(outcome.outcome).toBe('failure');
    expect(outcome.reason).toBe('backup-dir-not-writable');
    const status = readBackupStatus(dir);
    expect(status.state).toBe('ok');
    if (status.state !== 'ok') throw new Error('unreachable');
    expect(status.outcome.outcome).toBe('failure');
    expect(status.outcome.reason).toBe('backup-dir-not-writable');
    rmSync(dir, { recursive: true, force: true });
  });

  it('a previous success is replaced by the failure, never left stale', () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    const first = runBackup(dbPath, backupDir, testLogger);
    expect(first.outcome).toBe('success');
    const before = readBackupStatus(dir);
    expect(before.state).toBe('ok');
    if (before.state !== 'ok') throw new Error('unreachable');
    expect(before.outcome.outcome).toBe('success');
    // The next run fails (integrity check): the status must now say
    // failure, not keep showing the earlier success.
    const second = runBackup(dbPath, backupDir, testLogger, { verify: () => false });
    expect(second.outcome).toBe('failure');
    const after = readBackupStatus(dir);
    expect(after.state).toBe('ok');
    if (after.state !== 'ok') throw new Error('unreachable');
    expect(after.outcome.outcome).toBe('failure');
    expect(after.outcome.reason).toBe('integrity-check-failed');
    rmSync(dir, { recursive: true, force: true });
  });

  it('a source database that cannot be opened is a recorded failure', () => {
    const dir = tempDir();
    const dbPath = join(dir, 'source.db');
    writeFileSync(dbPath, 'this is not a sqlite database');
    const backupDir = join(dir, 'backups');
    const outcome = runBackup(dbPath, backupDir, testLogger);
    expect(outcome.outcome).toBe('failure');
    expect(outcome.reason).toBe('source-db-open-failed');
    const status = readBackupStatus(dir);
    expect(status.state).toBe('ok');
    if (status.state !== 'ok') throw new Error('unreachable');
    expect(status.outcome.reason).toBe('source-db-open-failed');
    rmSync(dir, { recursive: true, force: true });
  });

  it('a missing source database is a failure and no empty database is created', () => {
    const dir = tempDir();
    const dbPath = join(dir, 'missing.db');
    const backupDir = join(dir, 'backups');
    const outcome = runBackup(dbPath, backupDir, testLogger);
    expect(outcome.outcome).toBe('failure');
    expect(outcome.reason).toBe('source-db-missing');
    // The job must not have created an empty database at the missing path.
    expect(existsSync(dbPath)).toBe(false);
    const status = readBackupStatus(dir);
    expect(status.state).toBe('ok');
    if (status.state !== 'ok') throw new Error('unreachable');
    expect(status.outcome.reason).toBe('source-db-missing');
    rmSync(dir, { recursive: true, force: true });
  });

  it('a rename failure still records the failure and removes staging', () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    // Control the clock so the final filename is predictable, then put
    // a directory in its place: rename of the staging file must fail.
    const fixedNow = 1_790_000_000_000;
    const stamp = new Date(fixedNow).toISOString().replace(/[:.]/g, '-');
    mkdirSync(join(backupDir, `saber-lounge-${stamp}.db`), { recursive: true });
    const outcome = runBackup(dbPath, backupDir, testLogger, { now: () => fixedNow });
    expect(outcome.outcome).toBe('failure');
    expect(outcome.reason).toBe('backup-failed');
    expect(readdirSync(backupDir).some((name) => name.endsWith('.tmp'))).toBe(false);
    const status = readBackupStatus(dir);
    expect(status.state).toBe('ok');
    if (status.state !== 'ok') throw new Error('unreachable');
    expect(status.outcome.reason).toBe('backup-failed');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('backup line in /status (P0-R21, R2-008.3, P0-R23)', () => {
  it('reports none yet when no backup run has reported', () => {
    expect(formatStatus(BASE_STATUS)).toContain('Last backup: none yet');
  });

  it('reports a corrupt status file as unreadable, not as a success', () => {
    const status: BotStatus = { ...BASE_STATUS, lastBackup: { state: 'corrupt' } };
    expect(formatStatus(status)).toContain('Last backup: status unreadable (corrupt)');
    expect(formatStatus(status)).not.toContain('ok (');
  });

  it('reports an unavailable status file as unavailable, not as a success', () => {
    const status: BotStatus = { ...BASE_STATUS, lastBackup: { state: 'unavailable' } };
    expect(formatStatus(status)).toContain('Last backup: status unavailable');
    expect(formatStatus(status)).not.toContain('ok (');
  });

  it('reports a successful backup with its timestamp and filename', () => {
    const status: BotStatus = {
      ...BASE_STATUS,
      lastBackup: {
        state: 'ok',
        outcome: {
          outcome: 'success',
          at: 1_790_000_000_000,
          backupFile: 'saber-lounge-2026-12-02.db',
          reason: null,
          dbBytes: 12345,
          freeBytes: 999_999_999,
          requiredBytes: 10 * 1024 * 1024,
        },
      },
    };
    const text = formatStatus(status);
    expect(text).toContain('Last backup:');
    expect(text).toContain('ok (saber-lounge-2026-12-02.db)');
    expect(text).not.toContain('FAILED');
  });

  it('reports a failed backup loudly, with its reason', () => {
    const status: BotStatus = {
      ...BASE_STATUS,
      lastBackup: {
        state: 'ok',
        outcome: {
          outcome: 'failure',
          at: 1_790_000_000_000,
          backupFile: null,
          reason: 'insufficient-free-space',
          dbBytes: 12345,
          freeBytes: 4096,
          requiredBytes: 10 * 1024 * 1024,
        },
      },
    };
    expect(formatStatus(status)).toContain('Last backup: FAILED at');
    expect(formatStatus(status)).toContain('insufficient-free-space');
  });
});

describe('backup/purge coordination (P1-R23, D-P1-53)', () => {
  const TEST_KEY = 'test-only-tombstone-key-for-slice-5-tests';

  it('defers a backup while a purge is unfinished: no snapshot of pre-purge data', () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    // A purge in progress: its tombstone lives beside the database.
    const store = new TombstoneStore({
      dir,
      keys: loadTombstoneKeys({ ...process.env, DELETION_TOMBSTONE_KEY: TEST_KEY }),
      logger: testLogger,
    });
    const { hash, keyVersion } = store.computeHash('person', '555555555555555555');
    store.writeEntry({
      hash,
      kind: 'person',
      keyVersion,
      status: 'in-progress',
      steps: [],
      counts: {},
      createdAt: 1,
      updatedAt: 1,
    });
    const outcome = runBackup(dbPath, backupDir, testLogger);
    expect(outcome.outcome).toBe('failure');
    expect(outcome.reason).toBe('purge-in-progress');
    expect(outcome.backupFile).toBeNull();
    expect(listBackupFiles(backupDir)).toEqual([]);
    // Completing the purge re-allows backups; the previous
    // (non-)backup was not left behind.
    store.updateEntry(hash, { status: 'completed', completedAt: 1 });
    const after = runBackup(dbPath, backupDir, testLogger);
    expect(after.outcome).toBe('success');
    expect(after.backupFile).not.toBeNull();
  });

  it('defers a backup when the tombstone ledger is corrupt or lost, and records the failure', () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    // Corrupt ledger: unreadable, cannot prove no purge is running.
    writeFileSync(join(dir, 'deletion-tombstones.json'), '{not json');
    const corrupt = runBackup(dbPath, backupDir, testLogger);
    expect(corrupt.outcome).toBe('failure');
    expect(corrupt.reason).toBe('tombstone-unreadable');
    expect(corrupt.backupFile).toBeNull();
    expect(listBackupFiles(backupDir)).toEqual([]);
    // Lost ledger: the file is gone but the sentinel stands, so the
    // ledger was established and lost — also unreadable, also defers.
    rmSync(join(dir, 'deletion-tombstones.json'));
    writeFileSync(join(dir, 'deletion-tombstones.established'), '');
    const lost = runBackup(dbPath, backupDir, testLogger);
    expect(lost.outcome).toBe('failure');
    expect(lost.reason).toBe('tombstone-unreadable');
    expect(lost.backupFile).toBeNull();
    expect(listBackupFiles(backupDir)).toEqual([]);
  });
});

describe('backup/purge exclusion lock (P1-R23 follow-up, D-P1-56)', () => {
  it('defers when another process holds the exclusion lock, and succeeds once it is released', async () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    // Clean ledger: no tombstone file, no sentinel — the ledger
    // check passes, so the LOCK is what must defer the run. The
    // child stands in for a purge (or an external backup) inside
    // its window.
    const lockPath = join(dir, BACKUP_PURGE_LOCK_FILENAME);
    writeFileSync(lockPath, '');
    const child = holdLockFromChild(lockPath);
    try {
      await waitUntilLockHeld(lockPath);
      const deferred = runBackup(dbPath, backupDir, testLogger);
      expect(deferred.outcome).toBe('failure');
      expect(deferred.reason).toBe('backup-in-progress');
      expect(deferred.backupFile).toBeNull();
      expect(listBackupFiles(backupDir)).toEqual([]);
    } finally {
      await releaseLockChild(child);
    }
    // The lock is released: the same run now succeeds.
    const after = runBackup(dbPath, backupDir, testLogger);
    expect(after.outcome).toBe('success');
    expect(after.backupFile).not.toBeNull();
    expect(listBackupFiles(backupDir)).toHaveLength(1);
  });

  it('releases the lock on every run: sequential backups succeed and the lock file stays', () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const first = runBackup(dbPath, backupDir, testLogger);
    expect(first.outcome).toBe('success');
    const second = runBackup(dbPath, backupDir, testLogger);
    expect(second.outcome).toBe('success');
    // The lock file is never unlinked: both runs contended on the
    // same inode, and so will a purge or an external backup.
    expect(existsSync(join(dir, BACKUP_PURGE_LOCK_FILENAME))).toBe(true);
  });

  it('releases the lock on a failed run: an integrity failure does not block the next backup', () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const failing = runBackup(dbPath, backupDir, testLogger, { verify: () => false });
    expect(failing.outcome).toBe('failure');
    expect(failing.reason).toBe('integrity-check-failed');
    const after = runBackup(dbPath, backupDir, testLogger);
    expect(after.outcome).toBe('success');
  });

  it('defers when a purge crashes between the early check and the lock: the post-lock recheck catches it', () => {
    const dir = tempDir();
    const { dbPath } = buildSourceDb(dir);
    const backupDir = join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    // Clean ledger at the early check: no tombstone file, no
    // sentinel — so the early check passes and only the post-lock
    // recheck can save this run.
    const store = new TombstoneStore({
      dir,
      keys: loadTombstoneKeys({
        ...process.env,
        DELETION_TOMBSTONE_KEY: 'test-only-tombstone-key-for-slice-5-tests',
      }),
      logger: testLogger,
    });
    let entryHash = '';
    // The crash, simulated by the test hook: between the early
    // ledger check and the lock acquisition, a purge writes its
    // unfinished entry and dies — its lock is released with it
    // (nothing holds the lock here), but the unfinished ledger
    // remains. Without the post-lock recheck the backup would
    // acquire the free lock and snapshot pre-purge rows.
    const outcome = runBackup(dbPath, backupDir, testLogger, {
      onBeforeLock: () => {
        const { hash, keyVersion } = store.computeHash('person', '555555555555555555');
        entryHash = hash;
        store.writeEntry({
          hash,
          kind: 'person',
          keyVersion,
          status: 'in-progress',
          steps: [],
          counts: {},
          createdAt: 1,
          updatedAt: 1,
        });
      },
    });
    expect(outcome.outcome).toBe('failure');
    expect(outcome.reason).toBe('purge-in-progress');
    expect(outcome.backupFile).toBeNull();
    expect(listBackupFiles(backupDir)).toEqual([]);
    // Once the purge completes, the same run succeeds — the
    // deferral left nothing behind and the lock was released.
    store.updateEntry(entryHash, { status: 'completed', completedAt: 1 });
    const after = runBackup(dbPath, backupDir, testLogger);
    expect(after.outcome).toBe('success');
    expect(after.backupFile).not.toBeNull();
  });
});
