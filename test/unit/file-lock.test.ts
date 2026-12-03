import { closeSync, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileLock, tryFlockFd } from '../../src/core/file-lock.js';
import { holdLockFromChild, releaseLockChild, waitUntilLockHeld } from '../helpers.js';

describe('file lock — shared kernel-flock primitive (P1-R23 follow-up, D-P1-56)', () => {
  it('acquires and releases; the lock file stays (stable inode)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-file-lock-'));
    const lockPath = join(dir, 'test.lock');
    const lock = new FileLock(lockPath);
    expect(lock.isHeld).toBe(false);
    expect(lock.tryAcquire()).toBe(true);
    expect(lock.isHeld).toBe(true);
    expect(existsSync(lockPath)).toBe(true);
    lock.release();
    expect(lock.isHeld).toBe(false);
    // The file is never unlinked: the next acquire contends on the
    // same inode, and so does every other process.
    expect(existsSync(lockPath)).toBe(true);
    expect(lock.tryAcquire()).toBe(true);
    lock.release();
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses a second holder in the same process until released', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-file-lock-'));
    const lockPath = join(dir, 'test.lock');
    const first = new FileLock(lockPath);
    const second = new FileLock(lockPath);
    expect(first.tryAcquire()).toBe(true);
    expect(second.tryAcquire()).toBe(false);
    expect(second.isHeld).toBe(false);
    first.release();
    expect(second.tryAcquire()).toBe(true);
    second.release();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a re-entrant acquire on the same instance returns false', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-file-lock-'));
    const lock = new FileLock(join(dir, 'test.lock'));
    expect(lock.tryAcquire()).toBe(true);
    expect(lock.tryAcquire()).toBe(false);
    lock.release();
    rmSync(dir, { recursive: true, force: true });
  });

  it('release without acquire is a no-op', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-file-lock-'));
    const lock = new FileLock(join(dir, 'test.lock'));
    expect(() => lock.release()).not.toThrow();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a second PROCESS holding the lock excludes this process', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-file-lock-'));
    const lockPath = join(dir, 'test.lock');
    writeFileSync(lockPath, '');
    const child = holdLockFromChild(lockPath);
    try {
      await waitUntilLockHeld(lockPath);
      const lock = new FileLock(lockPath);
      expect(lock.tryAcquire()).toBe(false);
      expect(lock.isHeld).toBe(false);
    } finally {
      await releaseLockChild(child);
    }
    // The child's death releases the kernel lock: this process can
    // acquire it again.
    const after = new FileLock(lockPath);
    expect(after.tryAcquire()).toBe(true);
    after.release();
    rmSync(dir, { recursive: true, force: true });
  });

  it('tryFlockFd returns false when held and true when free', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-file-lock-'));
    const lockPath = join(dir, 'test.lock');
    const holder = new FileLock(lockPath);
    expect(holder.tryAcquire()).toBe(true);
    const fd = openSync(lockPath, 'a+');
    try {
      expect(tryFlockFd(fd)).toBe(false);
    } finally {
      closeSync(fd);
    }
    holder.release();
    const fd2 = openSync(lockPath, 'a+');
    try {
      expect(tryFlockFd(fd2)).toBe(true);
    } finally {
      closeSync(fd2);
    }
    rmSync(dir, { recursive: true, force: true });
  });
});
