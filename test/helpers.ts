import type { Clock } from '../src/core/clock.js';
import Database from 'better-sqlite3';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { migrate } from '../src/db/migrations/index.js';
import { loadTombstoneKeys, TombstoneStore } from '../src/core/tombstones.js';
import { FileLock } from '../src/core/file-lock.js';
import { DashboardCleanupStore } from '../src/modules/dashboard/cleanup-store.js';

/** Silent logger for tests. */
export const testLogger = pino({ level: 'silent' });

/** Fresh in-memory database with migration 001 applied. */
export function createTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db, testLogger);
  return db;
}

/** Invented fixture IDs only — no real tokens, guild IDs, or member IDs. */
export const FIXTURES = {
  guildId: '111111111111111111',
  clientId: '222222222222222222',
  ownerId: '333333333333333333',
  moderatorId: '444444444444444444',
  memberId: '555555555555555555',
  channelId: '666666666666666666',
  roleId: '777777777777777777',
} as const;

/**
 * Tombstone store for tests (Slice 5): a temp directory (the file
 * lives beside the database in production) and an injected test-only
 * HMAC key — never a real key, never a Discord token. The key is a
 * plain string, not a quoted token-looking literal. Returns the
 * store and its directory (for restore-marker tests).
 */
export function makeTestTombstones(clock?: Clock): {
  store: TombstoneStore;
  dir: string;
  reopen: () => TombstoneStore;
} {
  const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-tombstones-'));
  const reopen = () =>
    new TombstoneStore({
      dir,
      ...(clock === undefined ? {} : { clock }),
      keys: loadTombstoneKeys({
        ...process.env,
        DELETION_TOMBSTONE_KEY: 'test-only-tombstone-key-for-slice-5-tests',
      }),
      logger: testLogger,
    });
  return { store: reopen(), dir, reopen };
}

/** Dashboard cleanup store sharing a test data directory. Windows
 * cannot fsync directory handles; Linux tests keep the real sync. */
export function makeTestDashboardCleanup(dir: string): DashboardCleanupStore {
  return new DashboardCleanupStore(dir, process.platform === 'win32' ? () => undefined : undefined);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Hold a kernel flock on `lockPath` from a child process — the
 * exclusion is genuinely cross-process, not in-process bookkeeping.
 * `flock <file> sleep N` holds the lock for the command's
 * duration. The child is spawned detached (its own process group),
 * and releasing REQUIRES killing the group: `flock` forks to run
 * `sleep`, and the `sleep` child inherits the lock fd, so killing
 * only the `flock` parent leaves the lock held until `sleep`
 * exits. Use `releaseLockChild` to kill the group and wait for it.
 */
export function holdLockFromChild(lockPath: string, seconds = 30): ChildProcess {
  return spawn('flock', [lockPath, 'sleep', String(seconds)], {
    stdio: 'ignore',
    detached: true,
  });
}

/** Wait until a fresh lock attempt fails — i.e. the child holds it. */
export async function waitUntilLockHeld(lockPath: string): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const probe = new FileLock(lockPath);
    if (!probe.tryAcquire()) return;
    probe.release();
    if (Date.now() > deadline) throw new Error('child never acquired the lock');
    await sleep(10);
  }
}

/** Kill a child started by `holdLockFromChild` (whole process group) and wait for it to exit. */
export async function releaseLockChild(child: ChildProcess): Promise<void> {
  if (child.pid !== undefined) process.kill(-child.pid, 'SIGTERM');
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null) resolve();
    else child.on('exit', () => resolve());
  });
}
