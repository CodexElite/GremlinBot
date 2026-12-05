import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  fsyncSync,
  closeSync,
  openSync,
  chmodSync,
  chownSync,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkIntegrity } from '../db/connection.js';
import {
  tombstoneLedgerState,
  RESTORE_MARKER_FILENAME,
  TOMBSTONE_FILENAME,
  TOMBSTONE_SENTINEL_FILENAME,
} from './tombstones.js';
import { DEPLOYMENT_PROTOCOL_CAPABILITY } from './deployment-protocol.js';

export { DEPLOYMENT_PROTOCOL_CAPABILITY } from './deployment-protocol.js';

export interface CommandResult {
  status: number | null;
  stdout?: string;
  error?: Error;
}

export type ComposeBindingResult =
  | { ok: true; dataVolumeName: string; runtimeUser: string | null }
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
  const runtimeUser = service['user'];
  if (runtimeUser !== undefined && (typeof runtimeUser !== 'string' || runtimeUser.length === 0))
    return { ok: false, reason: 'compose-runtime-user-invalid' };
  const containerDatabase = environment?.['DATABASE_PATH'];
  if (typeof containerDatabase !== 'string' || !posix.isAbsolute(containerDatabase))
    return { ok: false, reason: 'compose-database-path-unavailable' };
  const mounts = Array.isArray(service['volumes']) ? service['volumes'] : [];
  if (
    mounts.some((value) => {
      const mount = record(value);
      return mount?.['target'] === containerDatabase;
    })
  )
    return { ok: false, reason: 'compose-data-mount-mismatch' };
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
  return {
    ok: true,
    dataVolumeName: volumeName,
    runtimeUser: typeof runtimeUser === 'string' ? runtimeUser : null,
  };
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
  return readTargetImageRuntime(image, run)?.capability ?? null;
}

export interface TargetImageRuntime {
  capability: number;
  uid: number;
  gid: number;
}

/** Reads the capability and effective runtime identity from the target image itself. */
export function readTargetImageRuntime(
  image: string,
  run: (command: string, args: readonly string[]) => CommandResult = (command, args) =>
    spawnSync(command, args as string[], { encoding: 'utf8' }),
  runtimeUser?: string | null,
): TargetImageRuntime | null {
  const inspected = run('docker', ['image', 'inspect', '--format', '{{.Id}}', image]);
  if (inspected.error !== undefined || inspected.status !== 0) return null;
  const imageId = String(inspected.stdout ?? '').trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) return null;
  const probeArgs = ['run', '--rm', '--network', 'none', '--read-only', '--entrypoint', 'node'];
  if (runtimeUser !== undefined && runtimeUser !== null) probeArgs.push('--user', runtimeUser);
  probeArgs.push(
    imageId,
    '--input-type=module',
    '-e',
    "import('./dist/core/deployment-protocol.js').then(({ DEPLOYMENT_PROTOCOL_CAPABILITY }) => process.stdout.write(JSON.stringify({ capability: DEPLOYMENT_PROTOCOL_CAPABILITY, uid: process.getuid(), gid: process.getgid() })))",
  );
  const result = run('docker', probeArgs);
  if (result.error !== undefined || result.status !== 0) return null;
  try {
    const value: unknown = JSON.parse(String(result.stdout ?? '').trim());
    const parsed = record(value);
    if (
      parsed === undefined ||
      typeof parsed['capability'] !== 'number' ||
      typeof parsed['uid'] !== 'number' ||
      typeof parsed['gid'] !== 'number' ||
      !Number.isSafeInteger(parsed['capability']) ||
      !Number.isSafeInteger(parsed['uid']) ||
      !Number.isSafeInteger(parsed['gid']) ||
      parsed['uid'] < 0 ||
      parsed['gid'] < 0
    )
      return null;
    return {
      capability: parsed['capability'],
      uid: parsed['uid'],
      gid: parsed['gid'],
    };
  } catch {
    return null;
  }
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

interface RestoreTransaction {
  backup: string;
  restoredAt: string;
  transaction: {
    version: 1;
    phase: 'checkpointing' | 'ready';
    snapshotChecksum: string;
    originalChecksum: string | null;
    stagedSnapshot: string;
    stagedInode?: string;
    protocol: number;
  };
}

function sha256(path: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readRestoreTransaction(dataDir: string): RestoreTransaction | null {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(dataDir, RESTORE_MARKER_FILENAME), 'utf8'),
    );
    const root = record(parsed);
    const raw = record(root?.['transaction']);
    const stage = raw?.['stagedSnapshot'];
    const stagedInode = raw?.['stagedInode'];
    const snapshotChecksum = raw?.['snapshotChecksum'];
    const originalChecksum = raw?.['originalChecksum'];
    if (
      typeof root?.['backup'] !== 'string' ||
      typeof root['restoredAt'] !== 'string' ||
      raw?.['version'] !== 1 ||
      (raw['phase'] !== 'checkpointing' && raw['phase'] !== 'ready') ||
      typeof snapshotChecksum !== 'string' ||
      !/^[a-f0-9]{64}$/.test(snapshotChecksum) ||
      (originalChecksum !== null &&
        (typeof originalChecksum !== 'string' || !/^[a-f0-9]{64}$/.test(originalChecksum))) ||
      (stagedInode !== undefined &&
        (typeof stagedInode !== 'string' || !/^\d+$/.test(stagedInode))) ||
      typeof stage !== 'string' ||
      basename(stage) !== stage ||
      !stage.startsWith('.deployment-snapshot-') ||
      !stage.endsWith('.db') ||
      raw['protocol'] !== DEPLOYMENT_PROTOCOL_CAPABILITY ||
      (raw['phase'] === 'checkpointing' && originalChecksum !== null) ||
      (raw['phase'] === 'ready' && typeof originalChecksum !== 'string')
    )
      return null;
    return {
      backup: root['backup'],
      restoredAt: root['restoredAt'],
      transaction: {
        version: 1,
        phase: raw['phase'],
        snapshotChecksum,
        originalChecksum,
        stagedSnapshot: stage,
        ...(stagedInode === undefined ? {} : { stagedInode }),
        protocol: DEPLOYMENT_PROTOCOL_CAPABILITY,
      },
    };
  } catch {
    return null;
  }
}

function writeRestoreTransaction(
  dataDir: string,
  marker: RestoreTransaction,
  initial: boolean,
): void {
  const markerPath = join(dataDir, RESTORE_MARKER_FILENAME);
  const tempPath = join(dataDir, `.restore-pending-${randomUUID()}.tmp`);
  let created = false;
  try {
    const fd = openSync(tempPath, 'wx', 0o600);
    created = true;
    try {
      writeFileSync(fd, JSON.stringify(marker));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (initial) {
      linkSync(tempPath, markerPath);
      rmSync(tempPath);
    } else renameSync(tempPath, markerPath);
    created = false;
    syncDirectory(dataDir);
  } finally {
    if (created) rmSync(tempPath, { force: true });
  }
}

function requireTombstoneLedger(dataDir: string): void {
  if (
    !existsSync(join(dataDir, TOMBSTONE_FILENAME)) ||
    !existsSync(join(dataDir, TOMBSTONE_SENTINEL_FILENAME)) ||
    tombstoneLedgerState(dataDir) !== 'none'
  )
    throw new Error('restore requires readable established tombstone evidence');
}

/** Stable CLI classifications; unexpected filesystem and SQLite details remain private. */
export class RestoreRecoveryError extends Error {
  constructor(
    readonly reason: 'restore-marker-invalid' | 'restore-checkpoint-busy',
    message: string,
  ) {
    super(message);
  }
}

function checkpointAndSync(dbPath: string, dbDir: string): string {
  const liveDb = new Database(dbPath, { fileMustExist: true });
  let checkpoint: Array<{ busy: number }> | undefined;
  try {
    checkpoint = liveDb.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
  } finally {
    liveDb.close();
  }
  if (checkpoint?.[0]?.busy === 1)
    throw new RestoreRecoveryError(
      'restore-checkpoint-busy',
      'live database checkpoint was not complete',
    );
  if (checkpoint?.[0]?.busy !== 0) throw new Error('live database checkpoint was not complete');
  const checkpointedDb = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    if (!checkIntegrity(checkpointedDb))
      throw new Error('live database failed integrity_check after checkpoint');
  } finally {
    checkpointedDb.close();
  }
  const liveFd = openSync(dbPath, 'r');
  try {
    fsyncSync(liveFd);
  } finally {
    closeSync(liveFd);
  }
  syncDirectory(dbDir);
  const checksum = sha256(dbPath);
  if (checksum === null) throw new Error('live database checksum unavailable after checkpoint');
  return checksum;
}

function verifySnapshotProtocol(snapshotPath: string): boolean {
  const db = new Database(snapshotPath, { readonly: true, fileMustExist: true });
  try {
    return (
      checkIntegrity(db) &&
      (db.pragma('user_version', { simple: true }) as number) === DEPLOYMENT_PROTOCOL_CAPABILITY
    );
  } finally {
    db.close();
  }
}

function prepareSnapshotOwnership(path: string, uid: number, gid: number): void {
  chownSync(path, uid, gid);
  chmodSync(path, 0o600);
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function installStagedSnapshot(options: {
  snapshotPath: string;
  expectedChecksum: string;
  dbPath: string;
  dataDir: string;
  runtimeUid: number;
  runtimeGid: number;
}): void {
  const dbDir = dirname(options.dbPath);
  if (
    resolve(options.snapshotPath) === resolve(options.dbPath) ||
    resolve(dirname(options.snapshotPath)) !== resolve(dbDir) ||
    sha256(options.snapshotPath)?.toLowerCase() !== options.expectedChecksum.toLowerCase() ||
    !verifySnapshotProtocol(options.snapshotPath)
  )
    throw new Error('staged snapshot changed or is incompatible');

  prepareSnapshotOwnership(options.snapshotPath, options.runtimeUid, options.runtimeGid);
  // An fsynced hard link keeps the checkpointed inode recoverable through rename.
  const originalPath = options.snapshotPath + '.original';
  const retained = lstatSync(originalPath, { throwIfNoEntry: false });
  if (retained === undefined) linkSync(options.dbPath, originalPath);
  else {
    const live = lstatSync(options.dbPath);
    if (!retained.isFile() || retained.dev !== live.dev || retained.ino !== live.ino)
      throw new Error('retained original does not match live database');
  }
  syncDirectory(dbDir);
  rmSync(options.dbPath + '-wal', { force: true });
  rmSync(options.dbPath + '-shm', { force: true });
  syncDirectory(dbDir);
  renameSync(options.snapshotPath, options.dbPath);
  syncDirectory(dbDir);

  const restoredChecksum = sha256(options.dbPath);
  const restoredEvidence = inspectDeploymentDatabase(
    options.dbPath,
    options.dataDir,
    DEPLOYMENT_PROTOCOL_CAPABILITY,
    true,
  );
  if (
    restoredChecksum?.toLowerCase() !== options.expectedChecksum.toLowerCase() ||
    !restoredEvidence.ok
  )
    throw new Error('restored live database failed final verification');
  rmSync(originalPath);
  syncDirectory(dbDir);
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
  allowRestoreMarker = false,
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
    if (
      ledger === 'unfinished' ||
      (!allowRestoreMarker && existsSync(join(dataDir, RESTORE_MARKER_FILENAME)))
    )
      return { ok: false, reason: 'restore-gate', checksum, unresolvedAnnouncements: 0 };

    const unsettledJobs = db
      .prepare(
        `SELECT count(*) AS count FROM outbox_jobs
         WHERE kind = 'announce' AND (
           state IN ('dispatching', 'needs_review') OR
           (state = 'pending' AND json_extract(payload, '$.sendStarted') IS NOT 0) OR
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
               AND j.kind = 'announce' AND j.state IN ('pending', 'dead')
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
  targetCapability: number,
  expectedChecksum: string,
  tempDir: string,
  databasePath: string,
): SnapshotInspection {
  const blocked = (reason: DeploymentGuardReason, checksum: string | null = null) => ({
    evidence: { ok: false, reason, checksum, unresolvedAnnouncements: 0 },
    stagedSnapshotPath: null,
  });
  if (targetCapability < DEPLOYMENT_PROTOCOL_CAPABILITY) return blocked('target-capability');
  const sourceChecksum = sha256(snapshotPath);
  if (sourceChecksum === null) return blocked('database-missing');
  if (sourceChecksum.toLowerCase() !== expectedChecksum.toLowerCase())
    return blocked('snapshot-checksum', sourceChecksum);
  const source = resolve(snapshotPath);
  const database = resolve(databasePath);
  let stagedSnapshotPath: string | null = null;
  let stagedCreated = false;
  try {
    mkdirSync(tempDir, { recursive: true, mode: 0o700 });
    stagedSnapshotPath = join(tempDir, `.deployment-snapshot-${randomUUID()}.db`);
    if (resolve(stagedSnapshotPath) === source || resolve(stagedSnapshotPath) === database)
      return blocked('snapshot-staging-failed');
    const fd = openSync(stagedSnapshotPath, 'wx', 0o600);
    stagedCreated = true;
    closeSync(fd);
    copyFileSync(snapshotPath, stagedSnapshotPath);
    const checksum = sha256(stagedSnapshotPath);
    if (checksum === null || checksum.toLowerCase() !== expectedChecksum.toLowerCase()) {
      rmSync(stagedSnapshotPath, { force: true });
      stagedCreated = false;
      return blocked('snapshot-checksum', checksum);
    }
    const snapshotDb = new Database(stagedSnapshotPath, { readonly: true, fileMustExist: true });
    let snapshotProtocol: number;
    try {
      snapshotProtocol = snapshotDb.pragma('user_version', { simple: true }) as number;
    } finally {
      snapshotDb.close();
    }
    if (snapshotProtocol !== DEPLOYMENT_PROTOCOL_CAPABILITY) {
      rmSync(stagedSnapshotPath, { force: true });
      stagedCreated = false;
      return blocked('snapshot-capability', checksum);
    }
    if (process.platform === 'linux') {
      const stagedFd = openSync(stagedSnapshotPath, 'r');
      try {
        fsyncSync(stagedFd);
      } finally {
        closeSync(stagedFd);
      }
      syncDirectory(tempDir);
    }
    if (
      !existsSync(join(tempDir, TOMBSTONE_FILENAME)) ||
      !existsSync(join(tempDir, TOMBSTONE_SENTINEL_FILENAME))
    ) {
      rmSync(stagedSnapshotPath, { force: true });
      stagedCreated = false;
      return blocked('tombstone-evidence', checksum);
    }
    const evidence = inspectDeploymentDatabase(stagedSnapshotPath, tempDir, targetCapability);
    if (!evidence.ok) {
      rmSync(stagedSnapshotPath, { force: true });
      stagedCreated = false;
      return { evidence, stagedSnapshotPath: null };
    }
    return { evidence: { ...evidence, checksum }, stagedSnapshotPath };
  } catch {
    if (stagedCreated && stagedSnapshotPath !== null) rmSync(stagedSnapshotPath, { force: true });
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
  runtimeUid: number;
  runtimeGid: number;
}): void {
  const dbDir = dirname(options.dbPath);
  if (
    resolve(dbDir) !== resolve(options.dataDir) ||
    resolve(dirname(options.snapshotPath)) !== resolve(dbDir) ||
    resolve(options.snapshotPath) === resolve(options.dbPath)
  )
    throw new Error('restore paths must share the verified data directory');
  if (existsSync(join(options.dataDir, RESTORE_MARKER_FILENAME)))
    throw new Error('restore marker already exists');
  requireTombstoneLedger(options.dataDir);
  const stagedChecksum = sha256(options.snapshotPath);
  if (
    stagedChecksum === null ||
    stagedChecksum.toLowerCase() !== options.expectedChecksum.toLowerCase()
  )
    throw new Error('staged snapshot checksum changed');

  if (!verifySnapshotProtocol(options.snapshotPath))
    throw new Error('restored snapshot protocol classification is missing or incompatible');
  if (lstatSync(options.snapshotPath + '.original', { throwIfNoEntry: false }) !== undefined)
    throw new Error('restore retention path is occupied');
  const transaction: RestoreTransaction = {
    backup: options.snapshotPath,
    restoredAt: new Date(options.restoredAt).toISOString(),
    transaction: {
      version: 1,
      phase: 'checkpointing',
      snapshotChecksum: options.expectedChecksum.toLowerCase(),
      originalChecksum: null,
      stagedSnapshot: basename(options.snapshotPath),
      stagedInode: lstatSync(options.snapshotPath, { bigint: true }).ino.toString(),
      protocol: DEPLOYMENT_PROTOCOL_CAPABILITY,
    },
  };
  writeRestoreTransaction(options.dataDir, transaction, true);
  const originalChecksum = checkpointAndSync(options.dbPath, dbDir);
  transaction.transaction.phase = 'ready';
  transaction.transaction.originalChecksum = originalChecksum;
  writeRestoreTransaction(options.dataDir, transaction, false);
  const liveEvidence = inspectDeploymentDatabase(
    options.dbPath,
    options.dataDir,
    DEPLOYMENT_PROTOCOL_CAPABILITY,
    true,
  );
  if (!liveEvidence.ok) throw new Error('live database changed or became incompatible');
  installStagedSnapshot({
    snapshotPath: options.snapshotPath,
    expectedChecksum: options.expectedChecksum,
    dbPath: options.dbPath,
    dataDir: options.dataDir,
    runtimeUid: options.runtimeUid,
    runtimeGid: options.runtimeGid,
  });
}

/** Reconciles an interrupted guard-owned restore without clearing its privacy marker. */
export function recoverVerifiedRestore(options: {
  action: 'resume' | 'abort';
  dbPath: string;
  dataDir: string;
  targetCapability: number;
  runtimeUid: number;
  runtimeGid: number;
}): 'installed' | 'aborted' {
  requireTombstoneLedger(options.dataDir);
  if (options.targetCapability < DEPLOYMENT_PROTOCOL_CAPABILITY)
    throw new Error('target image does not support the restore protocol');
  const marker = readRestoreTransaction(options.dataDir);
  if (marker === null)
    throw new RestoreRecoveryError(
      'restore-marker-invalid',
      'restore marker is not a guard-owned transaction',
    );
  const stagePath = join(options.dataDir, marker.transaction.stagedSnapshot);

  const originalPath = stagePath + '.original';
  if (
    resolve(dirname(options.dbPath)) !== resolve(options.dataDir) ||
    [stagePath, originalPath].some((path) => resolve(path) === resolve(options.dbPath))
  )
    throw new RestoreRecoveryError('restore-marker-invalid', 'invalid transaction paths');

  if (marker.transaction.phase === 'checkpointing') {
    if (
      sha256(stagePath)?.toLowerCase() !== marker.transaction.snapshotChecksum ||
      !verifySnapshotProtocol(stagePath)
    )
      throw new Error('staged snapshot is missing or incompatible');
    const liveBeforeCheckpoint = inspectDeploymentDatabase(
      options.dbPath,
      options.dataDir,
      options.targetCapability,
      true,
    );
    if (!liveBeforeCheckpoint.ok) throw new Error('live database is not safe to resume');
    marker.transaction.originalChecksum = checkpointAndSync(
      options.dbPath,
      dirname(options.dbPath),
    );
    marker.transaction.phase = 'ready';
    writeRestoreTransaction(options.dataDir, marker, false);
  }

  const liveChecksum = sha256(options.dbPath)?.toLowerCase();
  const stage = lstatSync(stagePath, { bigint: true, throwIfNoEntry: false });
  if (marker.transaction.stagedInode !== undefined) {
    // rename preserves the stage inode. A missing stage alone cannot prove
    // installation when the original happened to have identical bytes.
    const candidate = stage ?? lstatSync(options.dbPath, { bigint: true });
    if (!candidate.isFile() || candidate.ino.toString() !== marker.transaction.stagedInode)
      throw new Error('restore stage identity changed');
  }
  if (liveChecksum === marker.transaction.snapshotChecksum && stage === undefined) {
    const installed = inspectDeploymentDatabase(
      options.dbPath,
      options.dataDir,
      options.targetCapability,
      true,
    );
    if (!installed.ok || !verifySnapshotProtocol(options.dbPath))
      throw new Error('installed snapshot failed restore verification');
    if (options.action === 'abort')
      throw new Error('snapshot is already installed; abort is unsafe');
    syncDirectory(dirname(options.dbPath));
    if (
      marker.transaction.stagedInode !== undefined &&
      lstatSync(originalPath, { throwIfNoEntry: false })
    ) {
      if (sha256(originalPath) !== marker.transaction.originalChecksum)
        throw new Error('retained original checksum changed');
      rmSync(originalPath);
      syncDirectory(dirname(options.dbPath));
    }
    return 'installed';
  }

  if (liveChecksum !== marker.transaction.originalChecksum)
    throw new Error('restore state is ambiguous; preserve the marker and all database evidence');
  if (
    sha256(stagePath)?.toLowerCase() !== marker.transaction.snapshotChecksum ||
    !verifySnapshotProtocol(stagePath)
  )
    throw new Error('staged snapshot is missing or incompatible');
  const stagedEvidence = inspectDeploymentDatabase(
    stagePath,
    options.dataDir,
    options.targetCapability,
    true,
  );
  if (!stagedEvidence.ok) throw new Error('staged snapshot is not safe to install');
  if (options.action === 'abort') {
    const original = inspectDeploymentDatabase(
      options.dbPath,
      options.dataDir,
      options.targetCapability,
      true,
    );
    if (!original.ok) throw new Error('original database is not safe to resume after abort');
    return 'aborted';
  }

  const checkpointedChecksum = checkpointAndSync(options.dbPath, dirname(options.dbPath));
  if (checkpointedChecksum !== marker.transaction.originalChecksum)
    throw new Error('live database changed during restore recovery');
  if (marker.transaction.stagedInode === undefined) {
    if (lstatSync(originalPath, { throwIfNoEntry: false }) !== undefined)
      throw new Error('restore retention path is occupied');
    marker.transaction.stagedInode = lstatSync(stagePath, { bigint: true }).ino.toString();
    writeRestoreTransaction(options.dataDir, marker, false);
  }
  installStagedSnapshot({
    snapshotPath: stagePath,
    expectedChecksum: marker.transaction.snapshotChecksum,
    dbPath: options.dbPath,
    dataDir: options.dataDir,
    runtimeUid: options.runtimeUid,
    runtimeGid: options.runtimeGid,
  });
  return 'installed';
}
