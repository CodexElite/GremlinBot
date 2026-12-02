import { spawnSync } from 'node:child_process';
import { closeSync, ftruncateSync, openSync, writeSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * OS-level exclusive publisher lock — final-review acceptance criterion
 * supplementing the DB epoch fencing (R2-001) for the single-host deployment.
 *
 * P0-R19 redesign — why the P0-R17 helper version was still incomplete:
 * It opened a bot fd but acquired the flock on a *separate* open file
 * description in a detached helper process. If the helper group died
 * while the bot remained alive — including while the bot was suspended
 * (SIGSTOP, container pause), when it could not run its 15-second
 * heartbeat to notice — the kernel released the lock and another bot
 * using a different DB could acquire it. The original bot could then
 * resume before its heartbeat detected the loss. PID liveness is not
 * proof of lock ownership, and no watchdog/handshake/PID polling can
 * close that window: the lock's lifetime was bound to the helper, not
 * to the bot.
 *
 * This version binds the flock to the bot's own open file description
 * for its entire lifetime. `acquire()` opens the lock file once
 * (`'a+'`), then runs `flock -n 3` in fd mode with the already-open
 * fd passed to the child as fd 3 (`spawnSync` stdio). `flock(2)` locks
 * are associated with the open file description, not with the process
 * that called flock: the child locks the shared description and exits
 * without unlocking, and the parent retains the same open file
 * description — so the lock stays held by the bot's own fd until the
 * bot closes it or dies. Verified empirically (see tests): after the
 * `spawnSync` returns, a second flock fails; closing the bot fd
 * releases it; a contending `flock -n 3` returns status 1.
 * - No detached watchdog, no handshake file, no PID polling, no
 *   process group to kill. There is no helper whose death can create
 *   an ownership window.
 * - A suspended holder still holds its flock (the fd is open in the
 *   suspended process), so no contender can take over while it is
 *   alive, suspended or not. There is no stale timeout and elapsed
 *   heartbeat is never proof of death.
 * - When the holder process dies — clean exit, crash, or SIGKILL —
 *   the kernel closes its fds and releases the flock. Recovery after
 *   death/restart needs no operator action and no file surgery.
 * - Operator recovery for a live-but-hung holder is explicit and
 *   fail-closed: terminate the holder process (proven termination);
 *   only then does the kernel release the flock.
 * - The lock file is created once and NEVER unlinked, renamed, or
 *   recreated, so its inode is stable and no contender can unlink or
 *   rename a replacement live lock.
 * - The file content ({ pid, instanceId, acquiredAt, heartbeatAt })
 *   is informational only — written after the flock is held,
 *   refreshed by `heartbeat()` for observability, and NEVER used as
 *   proof of death or liveness.
 * - Spawn errors are handled from the `spawnSync` result, fail
 *   closed: a missing `flock` binary is `result.error` with code
 *   `ENOENT` (spawn does not throw synchronously for it), and
 *   `acquire()` throws a clear error so the bot refuses to start
 *   instead of running without a publisher lock. A non-zero flock
 *   status means the lock is held by another process → `acquire()`
 *   returns false.
 *
 * DB fencing is preserved and remains authoritative for dispatch
 * decisions when processes share a database. The OS lock is the
 * additional guard for processes that somehow use different
 * databases: with different DBs, DB fencing cannot help, but the
 * flock still permits only one publisher on the shared lock storage.
 *
 * Platform / storage limits (P0-R19, documented honestly):
 * - Supported Linux deployment only: `flock` must be present
 *   (util-linux on Debian/Ubuntu hosts, `util-linux` in the Docker
 *   runtime image — see Dockerfile). If `flock` is unavailable,
 *   `acquire()` throws and the bot refuses to start (fail closed).
 *   Windows/macOS local development without `flock` is unsupported
 *   for running the bot; run it in Docker instead.
 * - `flock` is advisory: a process that ignores it can still open
 *   the file, but every bot process acquires it, so exclusivity
 *   holds among bot processes.
 * - Lock storage must support `flock(2)`: local filesystems and
 *   Docker named volumes on the local driver do; NFS may not
 *   (flock over NFS is unreliable / may be emulated). The operator
 *   must verify flock works on the chosen storage; do not put the
 *   lock file on NFS without that verification. A shared Docker
 *   volume is the supported deployment: both containers share the
 *   same host kernel and filesystem, so the flock is enforced by
 *   that kernel across containers.
 * - Docker PID namespaces do not affect this lock: no pid is probed
 *   for any decision. Pids appear in the file content only, for
 *   human debugging.
 */
/**
 * OS-level exclusive publisher lock (see the module header). One
 * instance per process; the lock is held by the bot's own open file
 * descriptor from `acquire()` until `release()` or process death.
 * The file's content is informational only and is never used as
 * proof of liveness.
 */
export class OsPublisherLock {
  private fd: number | undefined;
  private readonly pid = process.pid;
  private acquiredAt: number | undefined;

  constructor(
    private readonly lockPath: string,
    private readonly instanceId: string,
  ) {}

  /** Held exactly while the bot's own fd is open and flocked. */
  get isHeld(): boolean {
    return this.fd !== undefined;
  }

  /** True if the `flock` command is available on this machine. */
  static flockAvailable(): boolean {
    try {
      const result = spawnSync('flock', ['--version'], { stdio: 'ignore' });
      return result.error === undefined;
    } catch {
      return false;
    }
  }

  /**
   * Acquire the exclusive publisher lock. Opens the lock file once
   * and flocks the bot's own fd (see the module header for why the
   * fd, not a helper process, must hold it). Returns false when
   * another bot process already holds it. Throws — fail closed, the
   * bot refuses to start — when `flock` is unavailable or cannot run.
   */
  acquire(): boolean {
    if (this.isHeld) return false;
    mkdirSync(dirname(this.lockPath), { recursive: true });
    const fd = openSync(this.lockPath, 'a+');
    // Bind the flock to this fd: pass it to the child as fd 3 and run
    // `flock -n 3` in fd mode. The child locks the shared open file
    // description and exits without unlocking; this process retains
    // the lock via its own fd until it closes it or dies.
    const result = spawnSync('flock', ['-n', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
    });
    if (result.error !== undefined) {
      closeSync(fd);
      const code = (result.error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        throw new Error(
          'flock command not found: the OS publisher lock requires Linux with flock (util-linux). Refusing to start (fail closed).',
        );
      }
      throw new Error(`failed to run flock: ${result.error.message}`);
    }
    if (result.status !== 0) {
      // Lock held by another process (flock -n fails immediately).
      closeSync(fd);
      return false;
    }
    this.fd = fd;
    const now = Date.now();
    this.acquiredAt = now;
    try {
      this.writeLockFile(now);
    } catch {
      this.release();
      return false;
    }
    return true;
  }

  /** Refresh the informational heartbeat in the lock file. Not a liveness proof. */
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

  /**
   * Release the lock: close the bot's own fd. The kernel releases
   * the flock when the last reference to the open file description
   * closes. The lock file itself is NEVER unlinked: the inode must
   * stay stable for the next holder.
   */
  release(): void {
    if (this.fd === undefined) return;
    const fd = this.fd;
    this.fd = undefined;
    try {
      closeSync(fd);
    } catch {
      // Ignore close errors on shutdown.
    }
    // Deliberately no unlink/rename of this.lockPath.
  }
}
