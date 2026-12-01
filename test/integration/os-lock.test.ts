import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OsPublisherLock, probePid } from '../../src/core/os-lock.js';

const paths: string[] = [];
afterEach(() => {
  for (const path of paths.splice(0)) rmSync(path, { force: true });
});

function lockPath(): string {
  const path = join(
    tmpdir(),
    `saber-test-lock-${process.pid}-${Math.random().toString(36).slice(2)}.lock`,
  );
  paths.push(path);
  return path;
}

describe('OS publisher lock — single-host exclusivity (final-review criterion)', () => {
  it('first holder acquires; a second process on the same host cannot', () => {
    const path = lockPath();
    const a = new OsPublisherLock(path, 'instance-a');
    const b = new OsPublisherLock(path, 'instance-b');
    expect(a.acquire()).toBe(true);
    expect(a.isHeld).toBe(true);
    expect(b.acquire()).toBe(false);
    expect(b.isHeld).toBe(false);
    a.release();
    expect(existsSync(path)).toBe(false);
  });

  it('release frees the lock for the next holder', () => {
    const path = lockPath();
    const a = new OsPublisherLock(path, 'instance-a');
    const b = new OsPublisherLock(path, 'instance-b');
    expect(a.acquire()).toBe(true);
    a.release();
    expect(b.acquire()).toBe(true);
    b.release();
  });

  it('a stale lock file from a dead process is cleaned up and the lock can be taken', () => {
    const path = lockPath();
    // Invented dead pid: 999999 is not a live process in any test environment.
    writeFileSync(path, JSON.stringify({ pid: 999999, instanceId: 'dead-instance' }));
    const lock = new OsPublisherLock(path, 'instance-new');
    expect(lock.acquire()).toBe(true);
    lock.release();
  });

  it('probePid distinguishes a live pid from a dead pid (P0-R10)', () => {
    expect(probePid(process.pid)).toBe('alive');
    expect(probePid(999999)).toBe('dead');
  });

  it('a lock file with a recent heartbeat is held even if the pid probe is inconclusive (P0-R10)', () => {
    const path = lockPath();
    // Heartbeat 5s ago, pid dead — heartbeat is primary, so this is held.
    writeFileSync(
      path,
      JSON.stringify({
        pid: 999999,
        instanceId: 'dead-instance',
        acquiredAt: Date.now() - 120_000,
        heartbeatAt: Date.now() - 5_000,
      }),
    );
    const lock = new OsPublisherLock(path, 'instance-new');
    expect(lock.acquire()).toBe(false);
    expect(existsSync(path)).toBe(true);
  });

  it('a lock file with an old heartbeat is stale even if the pid looks alive (P0-R10)', () => {
    const path = lockPath();
    // Heartbeat 120s ago, pid is our own live pid — heartbeat age wins.
    writeFileSync(
      path,
      JSON.stringify({
        pid: process.pid,
        instanceId: 'old-instance',
        acquiredAt: Date.now() - 120_000,
        heartbeatAt: Date.now() - 120_000,
      }),
    );
    const lock = new OsPublisherLock(path, 'instance-new');
    expect(lock.acquire()).toBe(true);
    lock.release();
  });

  it('heartbeat() refreshes the lock file heartbeat (P0-R10)', () => {
    const path = lockPath();
    const lock = new OsPublisherLock(path, 'instance-a');
    expect(lock.acquire()).toBe(true);
    const before = JSON.parse(readFileSync(path, 'utf8')) as { heartbeatAt: number };
    // Backdate the heartbeat in the file, then heartbeat() must refresh it.
    const stale = { ...before, heartbeatAt: Date.now() - 120_000 };
    writeFileSync(path, JSON.stringify(stale));
    expect(lock.heartbeat()).toBe(true);
    const after = JSON.parse(readFileSync(path, 'utf8')) as { heartbeatAt: number };
    expect(after.heartbeatAt).toBeGreaterThan(stale.heartbeatAt);
    lock.release();
  });

  it('a corrupt lock file is treated as held — fail closed (P0-R10)', () => {
    const path = lockPath();
    writeFileSync(path, 'not-json{{{');
    const lock = new OsPublisherLock(path, 'instance-new');
    expect(lock.acquire()).toBe(false);
    expect(existsSync(path)).toBe(true);
  });

  it('concurrent stale recovery: exactly one process acquires, losers do not unlink the winner (P0-R10)', async () => {
    const path = lockPath();
    // Stale by heartbeat age (120s) and by dead pid — both signals agree.
    writeFileSync(
      path,
      JSON.stringify({
        pid: 999999,
        instanceId: 'dead-instance',
        acquiredAt: Date.now() - 120_000,
        heartbeatAt: Date.now() - 120_000,
      }),
    );
    const { spawn } = await import('node:child_process');
    const scriptPath = join(tmpdir(), `saber-os-lock-child-${process.pid}.mts`);
    paths.push(scriptPath);
    // Child uses the actual OsPublisherLock implementation via tsx.
    const srcPath = join(process.cwd(), 'src', 'core', 'os-lock.ts');
    writeFileSync(
      scriptPath,
      [
        `import { OsPublisherLock } from ${JSON.stringify(srcPath)};`,
        'const lock = new OsPublisherLock(process.argv[2] as string, process.argv[3] as string, 60);',
        'const ok = lock.acquire();',
        'if (!ok) process.exit(2);',
        // Hold the lock for 1s so every other contender tries while it is live.
        'await new Promise((r) => setTimeout(r, 1000));',
        'lock.release();',
        'process.exit(0);',
        '',
      ].join('\n'),
    );
    const tsxPath = join(process.cwd(), 'node_modules', '.bin', 'tsx');
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => {
        return new Promise<number>((resolve) => {
          const child = spawn(tsxPath, [scriptPath, path, `instance-child-${i}`], {
            stdio: 'ignore',
          });
          child.on('close', (code) => resolve(code ?? -1));
          child.on('error', () => resolve(-1));
        });
      }),
    );
    const acquired = results.filter((code) => code === 0).length;
    const refused = results.filter((code) => code === 2).length;
    expect(acquired).toBe(1);
    expect(refused).toBe(7);
    // Winner released after its hold; no orphaned claim files remain.
    expect(existsSync(path)).toBe(false);
  }, 30_000);

  it('two local processes cannot both hold the lock (spawned-process check)', async () => {
    const path = lockPath();
    const { spawn } = await import('node:child_process');
    const holder = new OsPublisherLock(path, 'instance-parent');
    expect(holder.acquire()).toBe(true);
    // A separate OS process attempting the same atomic exclusive create
    // must fail while we hold the file open — this is the OS-level guarantee
    // the OsPublisherLock relies on, tested without needing a built dist.
    const childCode = `
      const fs = require('node:fs');
      try { fs.openSync(${JSON.stringify(path)}, 'wx'); process.exit(0); }
      catch { process.exit(2); }
    `;
    const result = await new Promise<number>((resolve) => {
      const child = spawn(process.execPath, ['-e', childCode], { stdio: 'ignore' });
      child.on('close', (code) => resolve(code ?? -1));
    });
    expect(result).toBe(2);
    holder.release();
  });
});
