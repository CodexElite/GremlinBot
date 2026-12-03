import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Shared cross-process exclusive file lock (Issue #12 follow-up, P1-R23).
 *
 * Why one primitive for two locks: the OS publisher lock
 * (`src/core/os-lock.ts`) and the backup/purge exclusion lock are the
 * same kernel mechanism — an `flock(2)` advisory lock held on an open
 * file description — and the same failure modes apply to both (spawn
 * errors fail closed, a suspended holder keeps the lock, a dead
 * holder releases it when the kernel closes its fds). Duplicating the
 * spawnSync dance would let the copies drift; both locks call
 * `tryFlockFd` on a file descriptor they opened themselves.
 *
 * Why `flock` (the command), not `fs.flock`: Node's standard library
 * has no flock binding. The `flock` command is invoked with the
 * bot's own open fd passed as child fd 3 (`flock -n 3`); flock locks
 * the shared open file description, so the child exiting does not
 * unlock it and the bot keeps the lock until it closes its own fd.
 * This is the same technique `src/core/os-lock.ts` proved in Phase 0
 * (P0-R19, P0-R22): the lock file is created once and never
 * unlinked, renamed, or recreated, so the inode stays stable and
 * two processes opening the same path lock the same file.
 *
 * Platform limits, inherited from the OS publisher lock: Linux +
 * util-linux `flock` only; advisory, so it excludes only processes
 * that also take the lock — a process that ignores the protocol can
 * still read the database (the runbook documents the protocol for
 * operator backups). Local filesystems and Docker named volumes on
 * the local driver support `flock(2)`; NFS may not — verify before
 * using one.
 */

/**
 * Try to take the non-blocking `flock` on an already-open file
 * descriptor. Returns true when the lock was acquired, false when
 * another process holds it. Throws when `flock` cannot be run at
 * all (fail closed: a missing `flock` binary is not evidence the
 * lock is free).
 *
 * @param fd - An open file descriptor to lock; the caller keeps
 *   ownership of the descriptor in every case.
 */
export function tryFlockFd(fd: number): boolean {
  const result = spawnSync('flock', ['-n', '3'], {
    stdio: ['ignore', 'ignore', 'ignore', fd],
  });
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new Error(
        'flock command not found: this lock requires Linux with flock (util-linux). Refusing to proceed (fail closed).',
      );
    }
    throw new Error(`failed to run flock: ${result.error.message}`);
  }
  return result.status === 0;
}

/** Lock file for the backup/purge exclusion (P1-R23), beside the database. */
export const BACKUP_PURGE_LOCK_FILENAME = 'backup-purge.lock';

/**
 * A non-blocking exclusive lock on a single file. The file is
 * created once and never unlinked or renamed (stable inode, same
 * rule as the OS publisher lock), so every process that opens the
 * same path contends on the same kernel lock. Releasing closes the
 * fd; the kernel releases the lock. The lock is advisory — it
 * excludes only cooperating processes.
 */
export class FileLock {
  private fd: number | undefined;

  /** @param lockPath - Absolute path of the lock file. */
  constructor(private readonly lockPath: string) {}

  /** True while this instance holds the lock. */
  get isHeld(): boolean {
    return this.fd !== undefined;
  }

  /**
   * Try to acquire the lock without blocking. Returns true when
   * acquired, false when another process holds it. Throws (fail
   * closed) when `flock` cannot be run. Re-entrant calls return
   * false — one `FileLock` instance holds at most one lock.
   */
  tryAcquire(): boolean {
    if (this.isHeld) {
      return false;
    }
    mkdirSync(dirname(this.lockPath), { recursive: true });
    const fd = openSync(this.lockPath, 'a+');
    let acquired: boolean;
    try {
      acquired = tryFlockFd(fd);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    if (!acquired) {
      closeSync(fd);
      return false;
    }
    this.fd = fd;
    return true;
  }

  /** Release the lock if held; a no-op otherwise. The file stays. */
  release(): void {
    if (this.fd === undefined) {
      return;
    }
    const fd = this.fd;
    this.fd = undefined;
    try {
      closeSync(fd);
    } catch {
      // The fd is closed or invalid; the lock is gone either way.
    }
  }
}
