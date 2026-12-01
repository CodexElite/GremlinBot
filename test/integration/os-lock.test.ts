import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OsPublisherLock } from '../../src/core/os-lock.js';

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
