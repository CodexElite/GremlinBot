import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import {
  existsSync,
  fsyncSync,
  closeSync,
  openSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkIntegrity, openDatabase } from '../db/connection.js';
import { tombstoneLedgerState, RESTORE_MARKER_FILENAME } from './tombstones.js';
import type { Logger } from './logger.js';

export const DEPLOYMENT_PROTOCOL_CAPABILITY = 3;

export interface CommandResult {
  status: number | null;
  stdout?: string;
  error?: Error;
}

export function quiesceDockerBot(
  composeFile: string,
  botService: string,
  run: (command: string, args: readonly string[]) => CommandResult = (command, args) =>
    spawnSync(command, args as string[], { encoding: 'utf8' }),
):
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'bot-quiescence-stop-failed'
        | 'bot-quiescence-check-failed'
        | 'bot-quiescence-not-verified';
    } {
  const composeArgs = (args: string[]) =>
    composeFile === '' ? ['compose', ...args] : ['compose', '-f', composeFile, ...args];
  const stopped = run('docker', composeArgs(['stop', botService]));
  if (stopped.error !== undefined || stopped.status !== 0)
    return { ok: false, reason: 'bot-quiescence-stop-failed' };
  const running = run('docker', composeArgs(['ps', '--status', 'running', '--services']));
  if (running.error !== undefined || running.status !== 0)
    return { ok: false, reason: 'bot-quiescence-check-failed' };
  if (
    String(running.stdout ?? '')
      .split(/\r?\n/)
      .some((line) => line.trim() === botService)
  )
    return { ok: false, reason: 'bot-quiescence-not-verified' };
  return { ok: true };
}

export type DeploymentGuardReason =
  | 'ok'
  | 'database-missing'
  | 'database-integrity'
  | 'schema-incompatible'
  | 'target-capability'
  | 'snapshot-capability'
  | 'snapshot-checksum'
  | 'unresolved-announcement-evidence'
  | 'restore-gate'
  | 'tombstone-evidence';

export interface DatabaseEvidence {
  ok: boolean;
  reason: DeploymentGuardReason;
  checksum: string | null;
  unresolvedAnnouncements: number;
}

export interface DeploymentGuardResult {
  ok: boolean;
  reason: DeploymentGuardReason;
  live: DatabaseEvidence;
  snapshot: DatabaseEvidence | null;
}

function sha256(path: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

function requiredTables(db: Database.Database): boolean {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
    name: string;
  }>;
  const names = new Set(rows.map((row) => row.name));
  return names.has('schema_migrations') && names.has('outbox_jobs') && names.has('publications');
}

export function inspectDeploymentDatabase(
  dbPath: string,
  dataDir: string,
  targetCapability: number,
): DatabaseEvidence {
  const checksum = sha256(dbPath);
  if (!existsSync(dbPath) || checksum === null)
    return { ok: false, reason: 'database-missing', checksum, unresolvedAnnouncements: 0 };

  let db: Database.Database;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
  } catch {
    return { ok: false, reason: 'database-missing', checksum, unresolvedAnnouncements: 0 };
  }
  try {
    if (!checkIntegrity(db) || !requiredTables(db))
      return { ok: false, reason: 'database-integrity', checksum, unresolvedAnnouncements: 0 };

    let migrationVersion = 0;
    try {
      const row = db.prepare('SELECT max(version) AS version FROM schema_migrations').get() as
        | { version: number | null }
        | undefined;
      migrationVersion = row?.version ?? 0;
    } catch {
      return { ok: false, reason: 'schema-incompatible', checksum, unresolvedAnnouncements: 0 };
    }
    if (migrationVersion < 1 || targetCapability < DEPLOYMENT_PROTOCOL_CAPABILITY)
      return {
        ok: false,
        reason: migrationVersion < 1 ? 'schema-incompatible' : 'target-capability',
        checksum,
        unresolvedAnnouncements: 0,
      };

    const ledger = tombstoneLedgerState(dataDir);
    if (ledger === 'unknown')
      return { ok: false, reason: 'tombstone-evidence', checksum, unresolvedAnnouncements: 0 };
    if (ledger === 'unfinished' || existsSync(join(dataDir, RESTORE_MARKER_FILENAME)))
      return { ok: false, reason: 'restore-gate', checksum, unresolvedAnnouncements: 0 };

    const unsettledJobs = db
      .prepare(
        `SELECT count(*) AS count FROM outbox_jobs
         WHERE kind = 'announce' AND state IN ('pending', 'dispatching', 'needs_review')`,
      )
      .get() as { count: number };
    const unsettledPublications = db
      .prepare(
        `SELECT count(*) AS count FROM publications
         WHERE type = 'announcement' AND (message_id IS NULL OR published_at IS NULL)`,
      )
      .get() as { count: number };
    const unresolved = unsettledJobs.count + unsettledPublications.count;
    if (unresolved > 0)
      return {
        ok: false,
        reason: 'unresolved-announcement-evidence',
        checksum,
        unresolvedAnnouncements: unresolved,
      };
  } catch {
    return { ok: false, reason: 'database-integrity', checksum, unresolvedAnnouncements: 0 };
  } finally {
    db.close();
  }
  return { ok: true, reason: 'ok', checksum, unresolvedAnnouncements: 0 };
}

export function inspectSnapshot(
  snapshotPath: string,
  snapshotCapability: number,
  expectedChecksum: string,
  tempDir: string,
): DatabaseEvidence {
  const checksum = sha256(snapshotPath);
  if (checksum === null)
    return { ok: false, reason: 'database-missing', checksum, unresolvedAnnouncements: 0 };
  if (checksum.toLowerCase() !== expectedChecksum.toLowerCase())
    return { ok: false, reason: 'snapshot-checksum', checksum, unresolvedAnnouncements: 0 };
  if (snapshotCapability < DEPLOYMENT_PROTOCOL_CAPABILITY)
    return { ok: false, reason: 'snapshot-capability', checksum, unresolvedAnnouncements: 0 };

  rmSync(tempDir, { recursive: true, force: true });
  mkdirSync(tempDir, { recursive: true });
  const evidence = inspectDeploymentDatabase(snapshotPath, tempDir, snapshotCapability);
  if (!evidence.ok) return evidence;
  return { ...evidence, checksum };
}

export function replaceDatabaseFromVerifiedSnapshot(options: {
  snapshotPath: string;
  dbPath: string;
  dataDir: string;
  restoredAt: number;
  logger: Logger;
}): void {
  const tempPath = join(options.dataDir, '.saber-lounge.restore.tmp');
  const dbDir = dirname(options.dbPath);
  mkdirSync(dbDir, { recursive: true });
  copyFileSync(options.snapshotPath, tempPath);

  const tempDb = openDatabase(tempPath, options.logger);
  try {
    if (!checkIntegrity(tempDb)) throw new Error('restored snapshot failed integrity_check');
  } finally {
    tempDb.close();
  }

  const fd = openSync(tempPath, 'r');
  fsyncSync(fd);
  closeSync(fd);
  const dbDirFd = openSync(dbDir === '.' ? process.cwd() : dbDir, 'r');
  fsyncSync(dbDirFd);
  closeSync(dbDirFd);
  const marker = join(options.dataDir, RESTORE_MARKER_FILENAME);
  renameSync(tempPath, options.dbPath);
  rmSync(options.dbPath + '-wal', { force: true });
  rmSync(options.dbPath + '-shm', { force: true });
  rmSync(tempPath + '-wal', { force: true });
  rmSync(tempPath + '-shm', { force: true });
  const renamedDbDirFd = openSync(dbDir === '.' ? process.cwd() : dbDir, 'r');
  fsyncSync(renamedDbDirFd);
  closeSync(renamedDbDirFd);

  const restoredDb = new Database(options.dbPath, { readonly: true, fileMustExist: true });
  try {
    if (!checkIntegrity(restoredDb))
      throw new Error('restored live database failed integrity_check');
  } finally {
    restoredDb.close();
  }

  const markerTemp = join(options.dataDir, '.restore-pending.json.tmp');
  writeFileSync(
    markerTemp,
    JSON.stringify({
      backup: options.snapshotPath,
      restoredAt: new Date(options.restoredAt).toISOString(),
    }),
  );
  const markerFd = openSync(markerTemp, 'r');
  fsyncSync(markerFd);
  closeSync(markerFd);
  renameSync(markerTemp, marker);
  const dataDirFd = openSync(options.dataDir, 'r');
  fsyncSync(dataDirFd);
  closeSync(dataDirFd);
}
