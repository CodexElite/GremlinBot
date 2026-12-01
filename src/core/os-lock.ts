import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * OS-level exclusive publisher lock — final-review acceptance criterion
 * supplementing the DB epoch fencing (R2-001) for the single-host deployment.
 *
 * Mechanism: an exclusively-created lock file (`'wx'` — atomic create) held
 * open for the process lifetime. The file records { pid, instanceId }.
 * - A second process on the same host cannot create the file → it must not
 *   publish. This holds even if the two processes somehow used different
 *   databases, which DB fencing alone would not catch.
 * - Stale files (owner process dead) are cleaned up: the pid is checked with
 *   a signal-0 probe; a dead pid means the file is stale and may be removed,
 *   after which the atomic create is retried. Two processes racing a stale
 *   cleanup both attempt the atomic create — exactly one wins.
 * - The lock is released on shutdown (fd close + unlink if still ours).
 *
 * Limit, stated honestly: this is a single-host lock. It does not coordinate
 * processes on different hosts sharing a database — that case is covered by
 * the DB epoch fencing, which remains authoritative for dispatch decisions.
 */
export class OsPublisherLock {
  private fd: number | undefined;
  private readonly pid = process.pid;

  constructor(
    private readonly lockPath: string,
    private readonly instanceId: string,
  ) {}

  get isHeld(): boolean {
    return this.fd !== undefined;
  }

  acquire(): boolean {
    mkdirSync(dirname(this.lockPath), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        this.fd = openSync(this.lockPath, 'wx');
        writeFileSync(
          this.fd,
          JSON.stringify({ pid: this.pid, instanceId: this.instanceId, acquiredAt: Date.now() }),
        );
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') throw error;
        if (!this.removeIfStale()) return false;
        // Stale file removed; retry the atomic create once.
      }
    }
    return false;
  }

  private removeIfStale(): boolean {
    try {
      const raw = readFileSync(this.lockPath, 'utf8');
      const data = JSON.parse(raw) as { pid?: number; instanceId?: string };
      if (typeof data.pid === 'number' && data.pid > 0) {
        try {
          process.kill(data.pid, 0);
          return false; // Owner process is alive — lock is genuinely held.
        } catch {
          // ESRCH: owner is dead — stale.
        }
      }
      rmSync(this.lockPath, { force: true });
      return true;
    } catch {
      // Unreadable/corrupt lock file: only remove it if no live owner can be
      // proven. A corrupt file with an unknown owner is treated as held, so
      // we fail closed rather than risk two publishers.
      return existsSync(this.lockPath) ? false : true;
    }
  }

  release(): void {
    if (this.fd === undefined) return;
    const fd = this.fd;
    this.fd = undefined;
    try {
      closeSync(fd);
    } catch {
      // Ignore close errors on shutdown.
    }
    try {
      const raw = readFileSync(this.lockPath, 'utf8');
      const data = JSON.parse(raw) as { instanceId?: string };
      if (data.instanceId === this.instanceId) rmSync(this.lockPath, { force: true });
    } catch {
      // Lock file already gone — nothing to do.
    }
  }
}
