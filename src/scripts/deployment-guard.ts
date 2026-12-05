import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { platform } from 'node:os';
import {
  inspectDeploymentDatabase,
  inspectSnapshot,
  replaceDatabaseFromVerifiedSnapshot,
  DEPLOYMENT_PROTOCOL_CAPABILITY,
  quiesceDockerBot,
} from '../core/deployment-guard.js';
import { BACKUP_PURGE_LOCK_FILENAME, FileLock } from '../core/file-lock.js';
import { getLogger } from '../core/logger.js';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function fail(reason: string): never {
  process.stderr.write(JSON.stringify({ ok: false, reason }) + '\n');
  process.exit(1);
}

const database = arg('--database');
const dataDir = arg('--data-dir');
const snapshot = arg('--snapshot');
const targetText = arg('--target-capability');
const snapshotText = arg('--snapshot-capability');
const snapshotChecksum = arg('--snapshot-checksum');
const composeFile = arg('--compose-file') ?? '';
const botService = arg('--bot-service') ?? 'bot';

if (!database || !dataDir) fail('missing-required-options');
if (targetText === undefined) fail('missing-target-capability');
const targetCapability = Number(targetText);
if (!Number.isSafeInteger(targetCapability) || targetCapability < DEPLOYMENT_PROTOCOL_CAPABILITY)
  fail('target-capability');
if (snapshot !== undefined && !existsSync(snapshot)) fail('database-missing');
if (snapshot !== undefined && (snapshotText === undefined || snapshotChecksum === undefined))
  fail('snapshot-evidence-missing');
if (snapshot !== undefined && !Number.isSafeInteger(Number(snapshotText)))
  fail('snapshot-capability');
if (platform() !== 'linux') fail('linux-required');

const quiescence = quiesceDockerBot(composeFile, botService);
if (!quiescence.ok) fail(quiescence.reason);

const lock = new FileLock(join(dataDir, BACKUP_PURGE_LOCK_FILENAME));
let liveEvidence: ReturnType<typeof inspectDeploymentDatabase> | undefined;
let snapshotEvidence: ReturnType<typeof inspectSnapshot> | undefined;
let guardOk = false;
let guardReason = 'ok';
try {
  if (!lock.tryAcquire()) {
    guardReason = 'backup-purge-lock-held';
  } else {
    liveEvidence = inspectDeploymentDatabase(database, dataDir, targetCapability);
    if (!liveEvidence.ok) {
      guardReason = liveEvidence.reason;
    } else if (snapshot !== undefined) {
      snapshotEvidence = inspectSnapshot(
        snapshot,
        Number(snapshotText),
        snapshotChecksum!,
        join(dataDir, '.deployment-snapshot-check'),
      );
      if (!snapshotEvidence.ok) {
        guardReason = snapshotEvidence.reason;
      } else {
        replaceDatabaseFromVerifiedSnapshot({
          snapshotPath: snapshot,
          dbPath: database,
          dataDir,
          restoredAt: Date.now(),
          logger: getLogger(),
        });
        guardOk = true;
      }
    } else {
      guardOk = true;
    }
  }
} finally {
  lock.release();
}

if (!guardOk) {
  process.stderr.write(JSON.stringify({ ok: false, reason: guardReason }) + '\n');
  process.exit(1);
}

process.stdout.write(
  JSON.stringify({
    ok: true,
    reason: 'ok',
    liveChecksum: liveEvidence?.checksum ?? null,
    snapshotChecksum: snapshotEvidence?.checksum ?? null,
    botRunning: false,
    botStartRequired: true,
  }) + '\n',
);
