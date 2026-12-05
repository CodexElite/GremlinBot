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
  replaceDatabaseFromVerifiedSnapshot,
  DEPLOYMENT_PROTOCOL_CAPABILITY,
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

  it('blocks checksum and capability mismatches for snapshots', () => {
    const f = fixture();
    expect(
      inspectSnapshot(
        f.dbPath,
        DEPLOYMENT_PROTOCOL_CAPABILITY,
        '0'.repeat(64),
        join(f.dir, '.snapshot-check'),
      ),
    ).toMatchObject({ ok: false, reason: 'snapshot-checksum' });
    expect(
      inspectSnapshot(
        f.dbPath,
        DEPLOYMENT_PROTOCOL_CAPABILITY - 1,
        checksum(f.dbPath),
        join(f.dir, '.snapshot-check'),
      ),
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
      inspectSnapshot(
        f.dbPath,
        DEPLOYMENT_PROTOCOL_CAPABILITY,
        checksum(f.dbPath),
        join(f.dir, '.snapshot-check'),
      ),
    ).toMatchObject({
      ok: false,
      reason: 'unresolved-announcement-evidence',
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

  it('holds the backup/purge lock across verified snapshot replacement', () => {
    if (process.platform !== 'linux') return;
    const f = fixture();
    const snapshot = join(f.dir, 'snapshot.db');
    const db = openDatabase(f.dbPath, testLogger);
    db.close();
    writeFileSync(snapshot, readFileSync(f.dbPath));
    const lock = new FileLock(join(f.dir, BACKUP_PURGE_LOCK_FILENAME));
    expect(lock.tryAcquire()).toBe(true);
    try {
      replaceDatabaseFromVerifiedSnapshot({
        snapshotPath: snapshot,
        dbPath: f.dbPath,
        dataDir: f.dir,
        restoredAt: Date.UTC(2026, 11, 4),
        logger: testLogger,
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
});
