import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../../src/db/migrations/index.js';
import { openDatabase } from '../../src/db/connection.js';
import {
  inspectDeploymentDatabase,
  inspectSnapshot,
  quiesceDockerBot,
  readTargetImageCapability,
  replaceDatabaseFromVerifiedSnapshot,
  DEPLOYMENT_PROTOCOL_CAPABILITY,
  verifyComposeBinding,
} from '../../src/core/deployment-guard.js';
import { FileLock } from '../../src/core/file-lock.js';
import { BACKUP_PURGE_LOCK_FILENAME } from '../../src/core/file-lock.js';
import { RESTORE_MARKER_FILENAME } from '../../src/core/tombstones.js';
import { testLogger } from '../helpers.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'gremlin-deployment-guard-test-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'live.db');
  const db = openDatabase(dbPath, testLogger);
  migrate(db, testLogger);
  db.close();
  return { dir, dbPath };
}

function checksum(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

describe('deployment safeguard', () => {
  it('passes an intact settled compatible database', () => {
    const f = fixture();
    expect(
      inspectDeploymentDatabase(f.dbPath, f.dir, DEPLOYMENT_PROTOCOL_CAPABILITY),
    ).toMatchObject({ ok: true, reason: 'ok', unresolvedAnnouncements: 0 });
  });

  it.each(['pending', 'dispatching', 'needs_review'])(
    'blocks unresolved announcement state %s',
    (state) => {
      const f = fixture();
      const db = openDatabase(f.dbPath, testLogger);
      db.prepare(
        "INSERT INTO outbox_jobs(idempotency_key, kind, payload, state, created_at, updated_at) VALUES (?, 'announce', '{}', ?, 1, 1)",
      ).run('fixture-marker', state);
      db.prepare(
        "INSERT INTO publications(type, channel_id, idempotency_key) VALUES ('announcement', '777777777777777777', 'fixture-marker')",
      ).run();
      db.close();
      expect(
        inspectDeploymentDatabase(f.dbPath, f.dir, DEPLOYMENT_PROTOCOL_CAPABILITY),
      ).toMatchObject({
        ok: false,
        reason: 'unresolved-announcement-evidence',
      });
    },
  );

  it('exempts only linked dead reservations with proven non-delivery', () => {
    const settled = fixture();
    const dead = openDatabase(settled.dbPath, testLogger);
    dead
      .prepare(
        "INSERT INTO outbox_jobs(idempotency_key, kind, payload, state, created_at, updated_at) VALUES ('dead-marker', 'announce', ?, 'dead', 1, 1)",
      )
      .run(JSON.stringify({ sendStarted: false }));
    dead
      .prepare(
        "INSERT INTO publications(type, channel_id, idempotency_key) VALUES ('announcement', '777777777777777777', 'dead-marker')",
      )
      .run();
    dead.close();
    expect(
      inspectDeploymentDatabase(settled.dbPath, settled.dir, DEPLOYMENT_PROTOCOL_CAPABILITY),
    ).toMatchObject({ ok: true, unresolvedAnnouncements: 0 });

    const uncertainJob = fixture();
    const uncertainJobDb = openDatabase(uncertainJob.dbPath, testLogger);
    uncertainJobDb
      .prepare(
        "INSERT INTO outbox_jobs(idempotency_key, kind, payload, state, created_at, updated_at) VALUES ('uncertain-job-only', 'announce', ?, 'dead', 1, 1)",
      )
      .run(JSON.stringify({ sendStarted: true }));
    uncertainJobDb.close();
    expect(
      inspectDeploymentDatabase(
        uncertainJob.dbPath,
        uncertainJob.dir,
        DEPLOYMENT_PROTOCOL_CAPABILITY,
      ),
    ).toMatchObject({ ok: false, reason: 'unresolved-announcement-evidence' });

    const uncertain = fixture();
    const uncertainDb = openDatabase(uncertain.dbPath, testLogger);
    uncertainDb
      .prepare(
        "INSERT INTO outbox_jobs(idempotency_key, kind, payload, state, created_at, updated_at) VALUES ('uncertain-marker', 'announce', ?, 'dead', 1, 1)",
      )
      .run(JSON.stringify({ sendStarted: true }));
    uncertainDb
      .prepare(
        "INSERT INTO publications(type, channel_id, idempotency_key) VALUES ('announcement', '777777777777777777', 'uncertain-marker')",
      )
      .run();
    uncertainDb.close();
    expect(
      inspectDeploymentDatabase(uncertain.dbPath, uncertain.dir, DEPLOYMENT_PROTOCOL_CAPABILITY),
    ).toMatchObject({ ok: false, reason: 'unresolved-announcement-evidence' });

    const orphan = fixture();
    const orphanDb = openDatabase(orphan.dbPath, testLogger);
    orphanDb
      .prepare(
        "INSERT INTO publications(type, channel_id, idempotency_key) VALUES ('announcement', '777777777777777777', 'orphan-marker')",
      )
      .run();
    orphanDb.close();
    expect(
      inspectDeploymentDatabase(orphan.dbPath, orphan.dir, DEPLOYMENT_PROTOCOL_CAPABILITY),
    ).toMatchObject({ ok: false, reason: 'unresolved-announcement-evidence' });
  });

  it('blocks checksum and capability mismatches for snapshots', () => {
    const f = fixture();
    expect(
      inspectSnapshot(
        f.dbPath,
        DEPLOYMENT_PROTOCOL_CAPABILITY,
        '0'.repeat(64),
        join(f.dir, '.snapshot-check'),
      ).evidence,
    ).toMatchObject({ ok: false, reason: 'snapshot-checksum' });
    expect(
      inspectSnapshot(
        f.dbPath,
        DEPLOYMENT_PROTOCOL_CAPABILITY - 1,
        checksum(f.dbPath),
        join(f.dir, '.snapshot-check'),
      ).evidence,
    ).toMatchObject({ ok: false, reason: 'snapshot-capability' });
  });

  it('blocks a snapshot that preserves unresolved announcement evidence', () => {
    const f = fixture();
    const db = openDatabase(f.dbPath, testLogger);
    db.prepare(
      "INSERT INTO outbox_jobs(idempotency_key, kind, payload, state, created_at, updated_at) VALUES ('snapshot-marker', 'announce', '{}', 'needs_review', 1, 1)",
    ).run();
    db.prepare(
      "INSERT INTO publications(type, channel_id, idempotency_key) VALUES ('announcement', '777777777777777777', 'snapshot-marker')",
    ).run();
    db.close();
    expect(
      inspectSnapshot(f.dbPath, DEPLOYMENT_PROTOCOL_CAPABILITY, checksum(f.dbPath), f.dir).evidence,
    ).toMatchObject({
      ok: false,
      reason: 'unresolved-announcement-evidence',
    });
  });

  it('reads target capability from the actual image instead of an operator value', () => {
    const imageId = `sha256:${'a'.repeat(64)}`;
    const run = vi
      .fn()
      .mockReturnValueOnce({ status: 0, stdout: imageId })
      .mockReturnValueOnce({ status: 0, stdout: String(DEPLOYMENT_PROTOCOL_CAPABILITY) });
    expect(readTargetImageCapability('saber-lounge-bot:test', run)).toBe(
      DEPLOYMENT_PROTOCOL_CAPABILITY,
    );
    expect(run).toHaveBeenCalledWith('docker', [
      'image',
      'inspect',
      '--format',
      '{{.Id}}',
      'saber-lounge-bot:test',
    ]);
    expect(run).toHaveBeenNthCalledWith(
      2,
      'docker',
      expect.arrayContaining(['run', '--rm', '--network', 'none', '--read-only', imageId]),
    );
    const invalidProbe = vi
      .fn()
      .mockReturnValueOnce({ status: 0, stdout: imageId })
      .mockReturnValueOnce({ status: 0, stdout: '3\n4' });
    expect(readTargetImageCapability('saber-lounge-bot:test', invalidProbe)).toBeNull();
  });

  it('binds the target image and database paths to the configured Compose service volume', () => {
    const f = fixture();
    const run = vi.fn((_command: string, args: readonly string[]) =>
      args.includes('config')
        ? {
            status: 0,
            stdout: JSON.stringify({
              services: {
                bot: {
                  image: 'saber-lounge-bot:test',
                  environment: { DATABASE_PATH: '/app/data/saber-lounge.db' },
                  volumes: [{ type: 'volume', source: 'bot-data', target: '/app/data' }],
                },
              },
              volumes: { 'bot-data': { name: 'gremlinbot_bot-data' } },
            }),
          }
        : { status: 0, stdout: f.dir },
    );
    const options = {
      composeFile: 'docker-compose.yml',
      service: 'bot',
      image: 'saber-lounge-bot:test',
      database: join(f.dir, 'saber-lounge.db'),
      dataDir: f.dir,
      run,
    };
    expect(verifyComposeBinding(options)).toEqual({
      ok: true,
      dataVolumeName: 'gremlinbot_bot-data',
    });
    expect(verifyComposeBinding({ ...options, image: 'unverified-image' })).toMatchObject({
      ok: false,
      reason: 'compose-service-image-mismatch',
    });
    expect(verifyComposeBinding({ ...options, dataDir: join(f.dir, 'elsewhere') })).toMatchObject({
      ok: false,
      reason: 'compose-data-path-mismatch',
    });
  });

  it('verifies bot stop before allowing the procedure to continue', () => {
    const run = vi
      .fn()
      .mockReturnValueOnce({ status: 0, stdout: '' })
      .mockReturnValueOnce({ status: 0, stdout: '' });
    expect(quiesceDockerBot('', 'bot', run)).toEqual({ ok: true });
    expect(run).toHaveBeenNthCalledWith(1, 'docker', ['compose', 'stop', 'bot']);
  });

  it('fails quiescence if the stop fails or the bot remains running', () => {
    expect(
      quiesceDockerBot(
        '',
        'bot',
        vi
          .fn()
          .mockReturnValueOnce({ status: 1, stdout: '' })
          .mockReturnValueOnce({ status: 0, stdout: '' }),
      ),
    ).toEqual({ ok: false, reason: 'bot-quiescence-stop-failed' });
    expect(
      quiesceDockerBot(
        '',
        'bot',
        vi
          .fn()
          .mockReturnValueOnce({ status: 0, stdout: '' })
          .mockReturnValueOnce({ status: 0, stdout: 'bot\n' }),
      ),
    ).toEqual({ ok: false, reason: 'bot-quiescence-not-verified' });
  });

  it('refuses quiescence while any container still has the data volume mounted', () => {
    expect(
      quiesceDockerBot(
        '',
        'bot',
        vi
          .fn()
          .mockReturnValueOnce({ status: 0, stdout: '' })
          .mockReturnValueOnce({ status: 0, stdout: '' })
          .mockReturnValueOnce({ status: 0, stdout: 'other-container\n' }),
        'gremlinbot_bot-data',
      ),
    ).toEqual({ ok: false, reason: 'bot-quiescence-not-verified' });
  });

  it('holds the backup/purge lock across verified snapshot replacement', () => {
    if (process.platform !== 'linux') return;
    const f = fixture();
    const snapshot = join(f.dir, 'snapshot.db');
    const db = openDatabase(f.dbPath, testLogger);
    db.close();
    writeFileSync(snapshot, readFileSync(f.dbPath));
    const expectedChecksum = checksum(snapshot);
    const staged = inspectSnapshot(
      snapshot,
      DEPLOYMENT_PROTOCOL_CAPABILITY,
      expectedChecksum,
      f.dir,
    );
    expect(staged.evidence.ok).toBe(true);
    expect(staged.stagedSnapshotPath).not.toBeNull();
    writeFileSync(snapshot, 'changed after staging');
    const lock = new FileLock(join(f.dir, BACKUP_PURGE_LOCK_FILENAME));
    expect(lock.tryAcquire()).toBe(true);
    try {
      replaceDatabaseFromVerifiedSnapshot({
        snapshotPath: staged.stagedSnapshotPath!,
        expectedChecksum,
        dbPath: f.dbPath,
        dataDir: f.dir,
        restoredAt: Date.UTC(2026, 11, 4),
      });
      expect(lock.isHeld).toBe(true);
      expect(existsSync(join(f.dir, RESTORE_MARKER_FILENAME))).toBe(true);
      const restored = new Database(f.dbPath, { readonly: true, fileMustExist: true });
      expect(restored.pragma('integrity_check', { simple: true })).toBe('ok');
      restored.close();
    } finally {
      lock.release();
    }
  });

  it('keeps the restore marker and live sidecars when checkpointing is blocked', () => {
    if (process.platform !== 'linux') return;
    const f = fixture();
    const snapshot = join(f.dir, 'snapshot.db');
    writeFileSync(snapshot, readFileSync(f.dbPath));
    const expectedChecksum = checksum(snapshot);
    const staged = inspectSnapshot(
      snapshot,
      DEPLOYMENT_PROTOCOL_CAPABILITY,
      expectedChecksum,
      f.dir,
    );
    expect(staged.evidence.ok).toBe(true);

    const reader = openDatabase(f.dbPath, testLogger);
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM streams').get();
    const writer = openDatabase(f.dbPath, testLogger);
    writer
      .prepare("INSERT INTO streams(twitch_stream_id, started_at) VALUES ('checkpoint-test', 1)")
      .run();
    writer.close();
    expect(existsSync(f.dbPath + '-wal')).toBe(true);

    try {
      expect(() =>
        replaceDatabaseFromVerifiedSnapshot({
          snapshotPath: staged.stagedSnapshotPath!,
          expectedChecksum,
          dbPath: f.dbPath,
          dataDir: f.dir,
          restoredAt: Date.UTC(2026, 11, 4),
        }),
      ).toThrow('live database checkpoint was not complete');
      expect(existsSync(join(f.dir, RESTORE_MARKER_FILENAME))).toBe(true);
      expect(existsSync(f.dbPath + '-wal')).toBe(true);
      expect(existsSync(f.dbPath + '-shm')).toBe(true);
    } finally {
      reader.exec('ROLLBACK');
      reader.close();
    }
  });
});
