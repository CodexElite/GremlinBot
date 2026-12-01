import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * OS-level exclusive publisher lock — final-review acceptance criterion
 * supplementing the DB epoch fencing (R2-001) for the single-host deployment.
 *
 * P0-R17 redesign — why the previous version was still nonexclusive:
 * The P0-R10 version used an elapsed heartbeat as proof of death and
 * unlinked/renamed the lock file to take over. A live but suspended
 * holder (SIGSTOP, container pause, long suspension) has an old
 * heartbeat, so a contender could take over while the old holder was
 * still alive. The old holder kept its open fd and kept writing its
 * heartbeat to the unlinked/renamed inode successfully, with `isHeld`
 * still true — so with different databases both processes could
 * publish. A delayed contender could also rename a replacement live
 * lock before checking its inode, and `existsSync` + rename restoration
 * can overwrite a new holder on POSIX. Elapsed heartbeat alone is
 * never proof of death.
 *
 * This version uses an actual kernel-held exclusive lock on a stable
 * shared inode: `flock(2)` via the `flock` command (util-linux /
 * busybox), on a lock file that is NEVER unlinked, renamed, or
 * recreated. The lock is held by a helper process (`flock -n <file>
 * sh -c '...'`) for as long as the bot holds it:
 * - The helper acquires a non-blocking exclusive flock. If another
 *   bot already holds it, `flock -n` exits immediately and
 *   `acquire()` returns false — no takeover, no unlink, no rename.
 * - A suspended holder still holds its flock, so no contender can
 *   take over while it is alive, suspended or not. There is no stale
 *   timeout to expire.
 * - When the holder process dies — clean exit, crash, or SIGKILL —
 *   the kernel releases the flock. The helper also watches the bot
 *   pid (`kill -0` every 1s) and exits within ~1s if the bot dies,
 *   so the lock is released even if the bot is SIGKILLed and cannot
 *   run its own cleanup. Recovery after death/restart therefore
 *   works without any operator action and without touching the file.
 * - Operator recovery for a live-but-hung holder is explicit and
 *   fail-closed: the operator must terminate the holder process
 *   (proven termination — kill the process, confirm it is gone);
 *   only then does the kernel release the flock. There is no
 *   automatic takeover of a live holder, ever.
 * - The lock file's inode is stable: it is created once (`'a+'`)
 *   and never unlinked, so a contender can never unlink or rename a
 *   replacement live lock, and there is no mismatch-restoration race.
 *   The file content ({ pid, instanceId, acquiredAt, heartbeatAt })
 *   is informational only — it is written after the flock is held,
 *   refreshed by `heartbeat()` for observability, and is NEVER used
 *   as proof of death or liveness.
 * - The helper is spawned in its own process group (`detached:
 *   true`). `release()` kills the whole group: killing only the
 *   `flock` process would leave its `sh` child holding the lock via
 *   the inherited fd, so the group kill is essential.
 *
 * DB fencing is preserved and remains authoritative for dispatch
 * decisions when processes share a database. The OS lock is the
 * additional guard for processes that somehow use different
 * databases: with different DBs, DB fencing cannot help, but the
 * flock still permits only one publisher on the shared lock storage.
 *
 * Platform / storage limits (P0-R17, documented honestly):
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
 *   lock file on NFS without that verification.
 * - Docker PID namespaces do not affect this lock: no pid is probed
 *   for any decision. Pids appear in the file content only, for
 *   human debugging.
 */
export class OsPublisherLock {
  private fd: number | undefined;
  private helper: ChildProcess | undefined;
  private handshakePath: string | undefined;
  private readonly pid = process.pid;
  private acquiredAt: number | undefined;

  constructor(
    private readonly lockPath: string,
    private readonly instanceId: string,
  ) {}

  get isHeld(): boolean {
    // Liveness is probed synchronously (see isProcessAlive): the
    // helper's `exitCode` is only updated by the event loop, which
    // may not have run yet.
    return (
      this.fd !== undefined &&
      this.helper !== undefined &&
      this.helper.pid !== undefined &&
      OsPublisherLock.isProcessAlive(this.helper.pid)
    );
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

  acquire(): boolean {
    if (this.isHeld) return false;
    mkdirSync(dirname(this.lockPath), { recursive: true });
    this.fd = openSync(this.lockPath, 'a+');
    const handshakePath = `${this.lockPath}.handshake-${this.pid}-${randomUUID()}`;
    this.handshakePath = handshakePath;
    let helper: ChildProcess;
    try {
      helper = spawn(
        'flock',
        [
          '-n',
          this.lockPath,
          'sh',
          '-c',
          'echo acquired > "$1"; while kill -0 "$2" 2>/dev/null; do sleep 1; done',
          'sh',
          handshakePath,
          String(this.pid),
        ],
        { detached: true, stdio: 'ignore' },
      );
    } catch (error) {
      this.closeFd();
      rmSync(handshakePath, { force: true });
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        throw new Error(
          'flock command not found: the OS publisher lock requires Linux with flock (util-linux). Refusing to start (fail closed).',
        );
      }
      throw error;
    }
    this.helper = helper;
    helper.unref();

    // `flock -n` decides immediately, so a short synchronous poll is
    // enough: either the handshake appears (acquired) or the helper
    // exits (lock already held). Blocking here is startup-only.
    const acquired = this.waitForHandshake(handshakePath, helper, 5_000);
    rmSync(handshakePath, { force: true });
    this.handshakePath = undefined;
    if (!acquired) {
      this.killHelperGroup();
      this.helper = undefined;
      this.closeFd();
      return false;
    }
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

  /**
   * Synchronous liveness probe for a child process. `helper.exitCode`
   * cannot be used here: `acquire()` blocks the event loop with
   * `Atomics.wait`, so Node never processes the child's exit event
   * and `exitCode` stays null. `process.kill(pid, 0)` alone is also
   * insufficient: an unreaped child is a zombie, and `kill(pid, 0)`
   * succeeds on zombies. On Linux, read `/proc/<pid>/stat` and treat
   * state `Z` (zombie) as dead; a missing `/proc` entry is dead.
   */
  private static isProcessAlive(pid: number): boolean {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen === -1) return true;
      const state = stat.slice(closeParen + 2).split(' ')[0];
      return state !== 'Z';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (killError) {
        return (killError as NodeJS.ErrnoException).code !== 'ESRCH';
      }
    }
  }

  private waitForHandshake(
    handshakePath: string,
    helper: ChildProcess,
    timeoutMs: number,
  ): boolean {
    const deadline = Date.now() + timeoutMs;
    const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
    while (Date.now() < deadline) {
      if (existsSync(handshakePath)) return true;
      if (helper.pid !== undefined && !OsPublisherLock.isProcessAlive(helper.pid)) {
        return false;
      }
      Atomics.wait(sleepBuffer, 0, 0, 10);
    }
    return false;
  }

  /** Refresh the informational heartbeat in the lock file. Not a liveness proof. */
  heartbeat(): boolean {
    if (!this.isHeld || this.fd === undefined) return false;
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

  private closeFd(): void {
    if (this.fd === undefined) return;
    const fd = this.fd;
    this.fd = undefined;
    try {
      closeSync(fd);
    } catch {
      // Ignore close errors.
    }
  }

  private killHelperGroup(): void {
    if (this.helper === undefined) return;
    const helper = this.helper;
    const pid = helper.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      // Already gone.
    }
    // Give the group a brief chance to exit, then force it. Use the
    // synchronous liveness probe (see isProcessAlive): `exitCode`
    // does not update while this thread is blocked in Atomics.wait.
    const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 1_000;
    while (Date.now() < deadline && OsPublisherLock.isProcessAlive(pid)) {
      Atomics.wait(sleepBuffer, 0, 0, 10);
    }
    if (OsPublisherLock.isProcessAlive(pid)) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }

  /**
   * Release the lock. Kills the whole helper process group (flock +
   * its sh child — killing only flock would leave the child holding
   * the inherited lock fd), closes our fd, and NEVER unlinks the
   * lock file: the inode must stay stable for the next holder.
   */
  release(): void {
    if (this.fd === undefined && this.helper === undefined) return;
    this.killHelperGroup();
    this.helper = undefined;
    this.closeFd();
    // Deliberately no unlink/rename of this.lockPath.
  }
}
