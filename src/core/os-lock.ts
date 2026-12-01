import {
  closeSync,
  existsSync,
  ftruncateSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * OS-level exclusive publisher lock — final-review acceptance criterion
 * supplementing the DB epoch fencing (R2-001) for the single-host deployment.
 *
 * Mechanism: an exclusively-created lock file (`'wx'` — atomic create) held
 * open for the process lifetime. The file records
 * { pid, instanceId, acquiredAt, heartbeatAt }.
 * - A second process on the same host cannot create the file → it must not
 *   publish. This holds even if the two processes somehow used different
 *   databases, which DB fencing alone would not catch.
 * - The holder refreshes `heartbeatAt` every 15s (see `heartbeat()`).
 *
 * Stale recovery (P0-R10) — what changed and why:
 * The previous code read the lock file, probed the pid, and then unlinked
 * the file unconditionally. Two processes racing a stale cleanup could
 * both read the stale file, one could remove it and recreate a live lock,
 * and the other could then unlink the *new* live lock and recreate its
 * own. Atomic `'wx'` creation alone does NOT guarantee stale-recovery
 * exclusivity — it only guarantees the create itself is atomic.
 *
 * The fix has three parts, and none of them alone is the guarantee:
 * 1. Heartbeat-first staleness. A lock file with a recent `heartbeatAt`
 *    is held, regardless of what the pid probe says. A lock file whose
 *    heartbeat is older than the stale threshold is stale, regardless
 *    of what the pid probe says. This matters in Docker, where pid
 *    numbers are namespaced: a pid in the file may refer to a different
 *    process, or to no process, in this container's PID namespace, so
 *    the pid probe is unreliable across namespaces and across shared
 *    lock storage. The heartbeat lives in the shared storage itself,
 *    so it is the primary signal. The pid probe is only a fallback
 *    for old-format files with no heartbeat.
 * 2. Atomic rename claim. A stale file is never unlinked in place.
 *    Instead it is atomically renamed to a unique claim path. Only
 *    one process can win that rename; the others get ENOENT and must
 *    retry the atomic create, not unlink anything.
 * 3. Verify-then-delete, fail closed. After the rename, the claimed
 *    file's inode and contents are re-checked against the snapshot
 *    that was probed. If they do not match — the file changed between
 *    probe and rename — the claim is restored if the lock path is
 *    free, or left orphaned (never at the lock path) if it is not,
 *    and acquisition fails closed. A mismatched claim is never
 *    deleted, and the process never acquires in that case.
 *
 * Pid-probe errors (P0-R10): `process.kill(pid, 0)` throwing `ESRCH`
 * means the process does not exist (dead). `EPERM` means a process
 * with that pid exists but cannot be signalled — that is alive, not
 * dead. Any other probe error is treated as unknown → held (fail
 * closed).
 *
 * Limit, stated honestly: this is a single-host / single shared-storage
 * lock. It does not coordinate processes on different hosts sharing a
 * database — that case is covered by the DB epoch fencing, which
 * remains authoritative for dispatch decisions. The rename-claim
 * narrows the stale-recovery race to a verified, fail-closed path; it
 * does not make stale recovery atomic with the subsequent create, so
 * a process that fails stale recovery must exit rather than publish.
 */
export type PidProbeResult = 'alive' | 'dead' | 'unknown';

/** Distinguish ESRCH (dead) from EPERM (alive, no permission) and others. */
export function probePid(pid: number): PidProbeResult {
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'dead';
    if (code === 'EPERM') return 'alive';
    return 'unknown';
  }
}

interface LockFileData {
  pid?: number;
  instanceId?: string;
  acquiredAt?: number;
  heartbeatAt?: number;
}

export class OsPublisherLock {
  private fd: number | undefined;
  private readonly pid = process.pid;
  private acquiredAt: number | undefined;

  constructor(
    private readonly lockPath: string,
    private readonly instanceId: string,
    private readonly staleSeconds = 60,
  ) {}

  get isHeld(): boolean {
    return this.fd !== undefined;
  }

  acquire(): boolean {
    mkdirSync(dirname(this.lockPath), { recursive: true });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        this.fd = openSync(this.lockPath, 'wx');
        const now = Date.now();
        this.acquiredAt = now;
        this.writeLockFile(now);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') throw error;
        if (!this.removeIfStale()) return false;
        // Stale file removed via rename claim; retry the atomic create.
      }
    }
    return false;
  }

  /** Refresh the heartbeat in the lock file. Returns false if not held. */
  heartbeat(): boolean {
    if (this.fd === undefined) return false;
    try {
      this.writeLockFile(Date.now());
      return true;
    } catch {
      return false;
    }
  }

  private writeLockFile(heartbeatAt: number): void {
    if (this.fd === undefined) return;
    const data = JSON.stringify({
      pid: this.pid,
      instanceId: this.instanceId,
      acquiredAt: this.acquiredAt ?? heartbeatAt,
      heartbeatAt,
    });
    ftruncateSync(this.fd, 0);
    const buffer = Buffer.from(data, 'utf8');
    writeSync(this.fd, buffer, 0, buffer.length, 0);
  }

  private readLockFile(): { data: LockFileData; ino: number; dev: number } | null {
    try {
      const stat = statSync(this.lockPath);
      const raw = readFileSync(this.lockPath, 'utf8');
      const data = JSON.parse(raw) as LockFileData;
      return { data, ino: stat.ino, dev: stat.dev };
    } catch {
      return null;
    }
  }

  private isStale(snapshot: { data: LockFileData }, now: number): boolean {
    const { data } = snapshot;
    if (typeof data.heartbeatAt === 'number') {
      // Heartbeat is primary: recent = held, old = stale, whatever the
      // pid probe says (Docker PID namespaces make the probe unreliable).
      return now - data.heartbeatAt > this.staleSeconds * 1000;
    }
    if (typeof data.pid === 'number' && data.pid > 0) {
      // Old-format file with no heartbeat: fall back to the pid probe.
      return probePid(data.pid) === 'dead';
    }
    // Corrupt / unknown owner: fail closed.
    return false;
  }

  private removeIfStale(): boolean {
    const snapshot = this.readLockFile();
    if (snapshot === null) {
      // Unreadable/corrupt lock file: only proceed if it is gone.
      return existsSync(this.lockPath) ? false : true;
    }
    if (!this.isStale(snapshot, Date.now())) return false;

    // Atomic rename claim: only one contender can win this rename.
    const claimPath = `${this.lockPath}.claim-${this.pid}-${randomUUID()}`;
    try {
      renameSync(this.lockPath, claimPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // ENOENT: another process already claimed/removed it — retry create.
      return code === 'ENOENT';
    }

    // Verify the claimed file is the exact stale file we probed.
    let claimed: { data: LockFileData; ino: number; dev: number } | null = null;
    try {
      const stat = statSync(claimPath);
      const raw = readFileSync(claimPath, 'utf8');
      claimed = { data: JSON.parse(raw) as LockFileData, ino: stat.ino, dev: stat.dev };
    } catch {
      claimed = null;
    }
    const matches =
      claimed !== null &&
      claimed.ino === snapshot.ino &&
      claimed.dev === snapshot.dev &&
      claimed.data.pid === snapshot.data.pid &&
      claimed.data.instanceId === snapshot.data.instanceId &&
      claimed.data.acquiredAt === snapshot.data.acquiredAt;
    if (!matches || claimed === null) {
      // The file changed between probe and rename. Never delete it.
      // Restore it if the lock path is free; otherwise leave it orphaned
      // (not at the lock path) and fail closed.
      try {
        if (!existsSync(this.lockPath)) renameSync(claimPath, this.lockPath);
      } catch {
        // Leave the claim file orphaned; do not acquire.
      }
      return false;
    }
    // Re-check staleness on the claimed file before deleting it.
    if (!this.isStale({ data: claimed.data }, Date.now())) {
      try {
        if (!existsSync(this.lockPath)) renameSync(claimPath, this.lockPath);
      } catch {
        // Leave the claim file orphaned; do not acquire.
      }
      return false;
    }
    rmSync(claimPath, { force: true });
    return true;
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
