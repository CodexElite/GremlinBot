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
import { dirname, join, posix, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkIntegrity } from '../db/connection.js';
import { tombstoneLedgerState, RESTORE_MARKER_FILENAME } from './tombstones.js';

/** Minimum target-binary protocol required to understand unsettled announcement evidence. */
export const DEPLOYMENT_PROTOCOL_CAPABILITY = 3;

export interface CommandResult {
  status: number | null;
  stdout?: string;
  error?: Error;
}

export type ComposeBindingResult =
  | { ok: true; dataVolumeName: string }
  | { ok: false; reason: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Confirms that the selected target image and host-side database paths are
 * the ones wired to the configured bot service's persistent data volume.
 */
export function verifyComposeBinding(options: {
  composeFile: string;
  service: string;
  image: string;
  database: string;
  dataDir: string;
  run?: (command: string, args: readonly string[]) => CommandResult;
}): ComposeBindingResult {
  const run =
    options.run ??
    ((command: string, args: readonly string[]) =>
      spawnSync(command, args as string[], { encoding: 'utf8' }));
  const prefix = options.composeFile === '' ? ['compose'] : ['compose', '-f', options.composeFile];
  const result = run('docker', [...prefix, 'config', '--format', 'json']);
  if (result.error !== undefined || result.status !== 0)
    return { ok: false, reason: 'compose-config-unavailable' };
  let config: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(String(result.stdout ?? ''));
    const root = record(parsed);
    if (root === undefined) return { ok: false, reason: 'compose-config-invalid' };
    config = root;
  } catch {
    return { ok: false, reason: 'compose-config-invalid' };
  }

  const services = record(config['services']);
  const service = record(services?.[options.service]);
  if (service === undefined || service['image'] !== options.image)
    return { ok: false, reason: 'compose-service-image-mismatch' };
  const environment = record(service['environment']);
  const containerDatabase = environment?.['DATABASE_PATH'];
  if (typeof containerDatabase !== 'string' || !posix.isAbsolute(containerDatabase))
    return { ok: false, reason: 'compose-database-path-unavailable' };
  const mounts = Array.isArray(service['volumes']) ? service['volumes'] : [];
  const databaseMounts = mounts
    .map(record)
    .filter(
      (mount): mount is Record<string, unknown> =>
        mount !== undefined &&
        typeof mount['target'] === 'string' &&
        typeof mount['type'] === 'string' &&
        typeof mount['source'] === 'string' &&
        posix.dirname(containerDatabase) === mount['target'],
    );
  if (databaseMounts.length !== 1) return { ok: false, reason: 'compose-data-mount-mismatch' };

  const mount = databaseMounts[0];
  const type = mount?.['type'];
  const source = mount?.['source'];
  if (typeof type !== 'string' || typeof source !== 'string')
    return { ok: false, reason: 'compose-data-mount-mismatch' };
  if (type !== 'volume') return { ok: false, reason: 'compose-data-mount-mismatch' };
  const volumes = record(config['volumes']);
  const definition = record(volumes?.[source]);
  const volumeName = typeof definition?.['name'] === 'string' ? definition['name'] : source;
  const inspected = run('docker', [
    'volume',
    'inspect',
    '--format',
    '{{ .Mountpoint }}',
    volumeName,
  ]);
  if (inspected.error !== undefined || inspected.status !== 0)
    return { ok: false, reason: 'compose-volume-unavailable' };
  const mountpoint = String(inspected.stdout ?? '').trim();
  if (mountpoint.length === 0) return { ok: false, reason: 'compose-volume-unavailable' };
  const hostMount = resolve(mountpoint);

  if (
    resolve(options.dataDir) !== hostMount ||
    resolve(options.database) !== resolve(hostMount, posix.basename(containerDatabase))
  )
    return { ok: false, reason: 'compose-data-path-mismatch' };
  return { ok: true, dataVolumeName: volumeName };
}

/** Stops the configured service and refuses to proceed while any container uses its data volume. */
export function quiesceDockerBot(
  composeFile: string,
  botService: string,
  run: (command: string, args: readonly string[]) => CommandResult = (command, args) =>
    spawnSync(command, args as string[], { encoding: 'utf8' }),
  dataVolumeName?: string,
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
  if (dataVolumeName !== undefined) {
    const mounted = run('docker', ['ps', '--quiet', '--filter', `volume=${dataVolumeName}`]);
    if (mounted.error !== undefined || mounted.status !== 0)
      return { ok: false, reason: 'bot-quiescence-check-failed' };
    if (String(mounted.stdout ?? '').trim() !== '')
      return { ok: false, reason: 'bot-quiescence-not-verified' };
  }
  return { ok: true };
}

/** Runs the capability probe in the target image so an operator cannot assert compatibility. */
export function readTargetImageCapability(
  image: string,
  run: (command: string, args: readonly string[]) => CommandResult = (command, args) =>
    spawnSync(command, args as string[], { encoding: 'utf8' }),
): number | null {
  const inspected = run('docker', ['image', 'inspect', '--format', '{{.Id}}', image]);
  if (inspected.error !== undefined || inspected.status !== 0) return null;
  const imageId = String(inspected.stdout ?? '').trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) return null;
  const result = run('docker', [
    'run',
    '--rm',
    '--network',
    'none',
    '--read-only',
    '--entrypoint',
    'node',
    imageId,
    '--input-type=module',
    '-e',
    "import('./dist/core/deployment-guard.js').then(({ DEPLOYMENT_PROTOCOL_CAPABILITY }) => process.stdout.write(String(DEPLOYMENT_PROTOCOL_CAPABILITY)))",
  ]);
  if (result.error !== undefined || result.status !== 0) return null;
  const value = String(result.stdout ?? '').trim();
  if (!/^[0-9]+$/.test(value)) return null;
  const capability = Number(value);
  return Number.isSafeInteger(capability) ? capability : null;
}

export type DeploymentGuardReason =
  | 'ok'
  | 'database-missing'
  | 'database-integrity'
  | 'schema-incompatible'
  | 'target-capability'
  | 'snapshot-capability'
  | 'snapshot-checksum'
  | 'snapshot-staging-failed'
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

export interface SnapshotInspection {
  evidence: DatabaseEvidence;
  stagedSnapshotPath: string | null;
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

/** Inspects integrity, tombstone gates, and announcement obligations without modifying the database. */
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
         WHERE kind = 'announce' AND (
           state IN ('pending', 'dispatching', 'needs_review') OR
           (state = 'dead' AND json_extract(payload, '$.sendStarted') IS NOT 0)
         )`,
      )
      .get() as { count: number };
    const unsettledPublications = db
      .prepare(
        `SELECT count(*) AS count FROM publications
         WHERE type = 'announcement' AND (message_id IS NULL OR published_at IS NULL)
           AND NOT EXISTS (
             SELECT 1 FROM outbox_jobs j
             WHERE j.idempotency_key = publications.idempotency_key
               AND j.kind = 'announce' AND j.state = 'dead'
               AND json_extract(j.payload, '$.sendStarted') = 0
               AND publications.message_id IS NULL AND publications.published_at IS NULL
           )`,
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

/** Copies a snapshot to the live data volume and validates that staged copy before restore. */
export function inspectSnapshot(
  snapshotPath: string,
  snapshotCapability: number,
  expectedChecksum: string,
  tempDir: string,
): SnapshotInspection {
  const blocked = (reason: DeploymentGuardReason, checksum: string | null = null) => ({
    evidence: { ok: false, reason, checksum, unresolvedAnnouncements: 0 },
    stagedSnapshotPath: null,
  });
  if (snapshotCapability < DEPLOYMENT_PROTOCOL_CAPABILITY) return blocked('snapshot-capability');
  const sourceChecksum = sha256(snapshotPath);
  if (sourceChecksum === null) return blocked('database-missing');
  if (sourceChecksum.toLowerCase() !== expectedChecksum.toLowerCase())
    return blocked('snapshot-checksum', sourceChecksum);

  const stagedSnapshotPath = join(tempDir, '.deployment-snapshot.db');
  try {
    mkdirSync(tempDir, { recursive: true, mode: 0o700 });
    rmSync(stagedSnapshotPath, { force: true });
    copyFileSync(snapshotPath, stagedSnapshotPath);
    const checksum = sha256(stagedSnapshotPath);
    if (checksum === null || checksum.toLowerCase() !== expectedChecksum.toLowerCase()) {
      rmSync(stagedSnapshotPath, { force: true });
      return blocked('snapshot-checksum', checksum);
    }
    const evidence = inspectDeploymentDatabase(stagedSnapshotPath, tempDir, snapshotCapability);
    if (!evidence.ok) {
      rmSync(stagedSnapshotPath, { force: true });
      return { evidence, stagedSnapshotPath: null };
    }
    return { evidence: { ...evidence, checksum }, stagedSnapshotPath };
  } catch {
    rmSync(stagedSnapshotPath, { force: true });
    return blocked('snapshot-staging-failed');
  }
}

/**
 * Durably gates restore, checkpoints the live WAL, then atomically installs
 * the already staged snapshot; failures after marker creation leave it standing.
 */
export function replaceDatabaseFromVerifiedSnapshot(options: {
  snapshotPath: string;
  expectedChecksum: string;
  dbPath: string;
  dataDir: string;
  restoredAt: number;
}): void {
  const dbDir = dirname(options.dbPath);
  if (
    resolve(dbDir) !== resolve(options.dataDir) ||
    resolve(dirname(options.snapshotPath)) !== resolve(dbDir)
  )
    throw new Error('restore paths must share the verified data directory');
  if (existsSync(join(options.dataDir, RESTORE_MARKER_FILENAME)))
    throw new Error('restore marker already exists');
  const stagedChecksum = sha256(options.snapshotPath);
  if (
    stagedChecksum === null ||
    stagedChecksum.toLowerCase() !== options.expectedChecksum.toLowerCase()
  )
    throw new Error('staged snapshot checksum changed');

  const tempDb = new Database(options.snapshotPath, { readonly: true, fileMustExist: true });
  try {
    if (!checkIntegrity(tempDb)) throw new Error('restored snapshot failed integrity_check');
  } finally {
    tempDb.close();
  }
  const stagedFd = openSync(options.snapshotPath, 'r');
  fsyncSync(stagedFd);
  closeSync(stagedFd);
  const stagedDirFd = openSync(dbDir, 'r');
  fsyncSync(stagedDirFd);
  closeSync(stagedDirFd);

  const marker = join(options.dataDir, RESTORE_MARKER_FILENAME);
  writeFileSync(
    marker,
    JSON.stringify({
      backup: options.snapshotPath,
      restoredAt: new Date(options.restoredAt).toISOString(),
    }),
    { flag: 'wx', mode: 0o600 },
  );
  const markerFd = openSync(marker, 'r');
  fsyncSync(markerFd);
  closeSync(markerFd);
  const dataDirFd = openSync(options.dataDir, 'r');
  fsyncSync(dataDirFd);
  closeSync(dataDirFd);

  const liveDb = new Database(options.dbPath, { fileMustExist: true });
  let checkpoint: Array<{ busy: number }> | undefined;
  try {
    checkpoint = liveDb.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
  } finally {
    liveDb.close();
  }
  if (checkpoint?.[0]?.busy !== 0) throw new Error('live database checkpoint was not complete');
  const checkpointedDb = new Database(options.dbPath, { readonly: true, fileMustExist: true });
  try {
    if (!checkIntegrity(checkpointedDb))
      throw new Error('live database failed integrity_check after checkpoint');
  } finally {
    checkpointedDb.close();
  }
  const liveFd = openSync(options.dbPath, 'r');
  fsyncSync(liveFd);
  closeSync(liveFd);
  const dbDirFd = openSync(dbDir, 'r');
  fsyncSync(dbDirFd);
  closeSync(dbDirFd);

  rmSync(options.dbPath + '-wal', { force: true });
  rmSync(options.dbPath + '-shm', { force: true });
  const sidecarDirFd = openSync(dbDir, 'r');
  fsyncSync(sidecarDirFd);
  closeSync(sidecarDirFd);

  renameSync(options.snapshotPath, options.dbPath);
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
}
