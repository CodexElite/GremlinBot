import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { platform } from 'node:os';
import {
  inspectDeploymentDatabase,
  inspectSnapshot,
  readTargetImageRuntime,
  replaceDatabaseFromVerifiedSnapshot,
  recoverVerifiedRestore,
  RestoreRecoveryError,
  DEPLOYMENT_PROTOCOL_CAPABILITY,
  quiesceDockerBot,
  verifyComposeBinding,
} from '../core/deployment-guard.js';
import { BACKUP_PURGE_LOCK_FILENAME, FileLock } from '../core/file-lock.js';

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
const targetImage = arg('--target-image');
const snapshotChecksum = arg('--snapshot-checksum');
const resumeRestore = process.argv.includes('--resume-restore');
const abortRestore = process.argv.includes('--abort-restore');
const composeFile = arg('--compose-file') ?? '';
const botService = arg('--bot-service') ?? 'bot';

if (!database || !dataDir) fail('missing-required-options');
if (!targetImage) fail('missing-target-image');
if (resolve(dirname(database)) !== resolve(dataDir)) fail('database-data-directory-mismatch');
if (resumeRestore && abortRestore) fail('conflicting-restore-recovery-actions');
if ((resumeRestore || abortRestore) && snapshot !== undefined)
  fail('restore-recovery-does-not-accept-snapshot');
if (snapshot !== undefined && !existsSync(snapshot)) fail('database-missing');
if (snapshot !== undefined && snapshotChecksum === undefined) fail('snapshot-evidence-missing');
if (platform() !== 'linux') fail('linux-required');
const composeBinding = verifyComposeBinding({
  composeFile,
  service: botService,
  image: targetImage,
  database,
  dataDir,
});
if (!composeBinding.ok) fail(composeBinding.reason);
const targetRuntime = readTargetImageRuntime(targetImage, undefined, composeBinding.runtimeUser);
if (targetRuntime === null || targetRuntime.capability < DEPLOYMENT_PROTOCOL_CAPABILITY)
  fail('target-capability');
const targetCapability = targetRuntime.capability;

const quiescence = quiesceDockerBot(
  composeFile,
  botService,
  undefined,
  composeBinding.dataVolumeName,
);
if (!quiescence.ok) fail(quiescence.reason);

const lock = new FileLock(join(dataDir, BACKUP_PURGE_LOCK_FILENAME));
let liveEvidence: ReturnType<typeof inspectDeploymentDatabase> | undefined;
let snapshotEvidence: ReturnType<typeof inspectSnapshot> | undefined;
let guardOk = false;
let guardReason = 'ok';
try {
  if (!lock.tryAcquire()) {
    guardReason = 'backup-purge-lock-held';
  } else if (resumeRestore || abortRestore) {
    try {
      snapshotEvidence = undefined;
      const state = recoverVerifiedRestore({
        action: resumeRestore ? 'resume' : 'abort',
        dbPath: database,
        dataDir,
        targetCapability,
        runtimeUid: targetRuntime.uid,
        runtimeGid: targetRuntime.gid,
      });
      liveEvidence = inspectDeploymentDatabase(database, dataDir, targetCapability, true);
      if (!liveEvidence.ok) {
        guardReason = liveEvidence.reason;
      } else {
        guardOk = true;
        guardReason = state === 'aborted' ? 'restore-aborted' : 'ok';
      }
    } catch (error) {
      guardReason =
        error instanceof RestoreRecoveryError ? error.reason : 'restore-recovery-failed';
    }
  } else {
    liveEvidence = inspectDeploymentDatabase(database, dataDir, targetCapability);
    if (!liveEvidence.ok) {
      guardReason = liveEvidence.reason;
    } else if (snapshot !== undefined) {
      snapshotEvidence = inspectSnapshot(
        snapshot,
        targetCapability,
        snapshotChecksum!,
        dataDir,
        database,
      );
      if (!snapshotEvidence.evidence.ok || snapshotEvidence.stagedSnapshotPath === null) {
        guardReason = snapshotEvidence.evidence.reason;
      } else {
        try {
          replaceDatabaseFromVerifiedSnapshot({
            snapshotPath: snapshotEvidence.stagedSnapshotPath,
            expectedChecksum: snapshotChecksum!,
            dbPath: database,
            dataDir,
            restoredAt: Date.now(),
            runtimeUid: targetRuntime.uid,
            runtimeGid: targetRuntime.gid,
          });
          guardOk = true;
        } catch {
          guardReason = 'restore-failed';
        }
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
    reason: guardReason,
    liveChecksum: liveEvidence?.checksum ?? null,
    snapshotChecksum: snapshotEvidence?.evidence.checksum ?? null,
    restoreRecovery: guardReason === 'restore-aborted' ? 'aborted' : undefined,
    botRunning: false,
    botStartRequired: true,
  }) + '\n',
);
