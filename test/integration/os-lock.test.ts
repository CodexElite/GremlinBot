import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OsPublisherLock } from '../../src/core/os-lock.js';

const paths: string[] = [];
afterEach(() => {
  for (const path of paths.splice(0)) rmSync(path, { force: true, recursive: true });
});

function lockPath(): string {
  const path = join(
    tmpdir(),
    `saber-test-lock-${process.pid}-${Math.random().toString(36).slice(2)}.lock`,
  );
  paths.push(path);
  return path;
}

/** No helper/handshake/claim files may be left behind for this lock path. */
function strayFilesFor(path: string): string[] {
  const dir = tmpdir();
  const base = path.split('/').pop() ?? '';
  return readdirSync(dir).filter((name) => name.startsWith(base) && name !== base);
}

function childScript(): string {
  const scriptPath = join(
    tmpdir(),
    `saber-os-lock-child-${process.pid}-${Math.random().toString(36).slice(2)}.mts`,
  );
  paths.push(scriptPath);
  const srcPath = join(process.cwd(), 'src', 'core', 'os-lock.ts');
  writeFileSync(
    scriptPath,
    [
      `import { OsPublisherLock } from ${JSON.stringify(srcPath)};`,
      'const lock = new OsPublisherLock(process.argv[2] as string, process.argv[3] as string);',
      'const ok = lock.acquire();',
      'if (!ok) process.exit(2);',
      // Hold the lock until the parent kills us (SIGTERM/SIGKILL/SIGSTOP
      // are delivered by the test via the child pid), then release.
      // (A never-resolving top-level await exits Node with code 13, so
      // keep the event loop alive with an interval instead.)
      'setInterval(() => undefined, 1000);',
    ].join('\n'),
  );
  return scriptPath;
}

function spawnChild(
  scriptPath: string,
  lock: string,
  instanceId: string,
  extraEnv: Record<string, string> = {},
  stdio: 'ignore' | 'pipe' = 'ignore',
): ChildProcess {
  // Run the child with plain `node --import tsx`, not the tsx binary:
  // the tsx binary is a shell wrapper that spawns node as a child, so
  // SIGSTOP/SIGKILL to the wrapper pid would leave the real holder
  // alive. With `node --import tsx` the spawned pid IS the holder, so
  // signals work and the flock is bound to that process's own fd.
  return spawn(process.execPath, ['--import', 'tsx', scriptPath, lock, instanceId], {
    stdio,
    env: { ...process.env, ...extraEnv },
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("OS publisher lock — flock bound to the bot's own fd (P0-R19)", () => {
  it('first holder acquires; a second process on the same host cannot', () => {
    const path = lockPath();
    const a = new OsPublisherLock(path, 'instance-a');
    const b = new OsPublisherLock(path, 'instance-b');
    expect(a.acquire()).toBe(true);
    expect(a.isHeld).toBe(true);
    expect(b.acquire()).toBe(false);
    expect(b.isHeld).toBe(false);
    a.release();
    expect(a.isHeld).toBe(false);
    // The lock file itself is never unlinked: the inode stays stable.
    expect(existsSync(path)).toBe(true);
    expect(strayFilesFor(path)).toEqual([]);
  });

  it('release frees the lock for the next holder, on the same inode', () => {
    const path = lockPath();
    const inoBefore = statSync(path, { throwIfNoEntry: false });
    const a = new OsPublisherLock(path, 'instance-a');
    const b = new OsPublisherLock(path, 'instance-b');
    expect(a.acquire()).toBe(true);
    const inoHeld = statSync(path).ino;
    a.release();
    expect(b.acquire()).toBe(true);
    expect(b.isHeld).toBe(true);
    const inoAfter = statSync(path).ino;
    // Stable inode across acquire/release/re-acquire: never unlinked.
    expect(inoHeld).toBe(inoAfter);
    if (inoBefore) expect(inoBefore.ino).toBe(inoHeld);
    b.release();
    expect(existsSync(path)).toBe(true);
    expect(strayFilesFor(path)).toEqual([]);
  });

  it('a stale lock file from a dead process does not block takeover — the kernel released it', () => {
    const path = lockPath();
    // A leftover file with dead-pid content from a previous version.
    // The flock is free (no process holds it), so acquisition succeeds
    // without any unlink/rename of the file.
    writeFileSync(
      path,
      JSON.stringify({ pid: 999999, instanceId: 'dead-instance', heartbeatAt: 0 }),
    );
    const lock = new OsPublisherLock(path, 'instance-new');
    expect(lock.acquire()).toBe(true);
    expect(existsSync(path)).toBe(true);
    lock.release();
  });

  it('heartbeat() refreshes the informational heartbeat; it is not a liveness proof', () => {
    const path = lockPath();
    const lock = new OsPublisherLock(path, 'instance-a');
    expect(lock.acquire()).toBe(true);
    const before = JSON.parse(readFileSync(path, 'utf8')) as { heartbeatAt: number };
    const stale = { ...before, heartbeatAt: Date.now() - 120_000 };
    writeFileSync(path, JSON.stringify(stale));
    expect(lock.heartbeat()).toBe(true);
    const after = JSON.parse(readFileSync(path, 'utf8')) as { heartbeatAt: number };
    expect(after.heartbeatAt).toBeGreaterThan(stale.heartbeatAt);
    lock.release();
  });

  it('flockAvailable() is true where flock exists', () => {
    expect(OsPublisherLock.flockAvailable()).toBe(true);
  });

  it('a live suspended (SIGSTOP) holder cannot be taken over — no heartbeat timeout (P0-R19)', async () => {
    const path = lockPath();
    const script = childScript();
    const holder = spawnChild(script, path, 'instance-paused');
    for (let i = 0; i < 50 && !existsSync(path); i++) await sleep(100);
    await sleep(500);
    expect(holder.exitCode).toBeNull();
    // Suspend the holder: it cannot heartbeat, cannot run, but it is alive.
    holder.kill('SIGSTOP');
    await sleep(500);
    // A contender must NOT take over a live suspended holder, even
    // though its heartbeat is now stale (this is the P0-R17 failure).
    const contender = new OsPublisherLock(path, 'instance-contender');
    expect(contender.acquire()).toBe(false);
    expect(contender.isHeld).toBe(false);
    // Resume and kill the holder; the lock is then free.
    holder.kill('SIGCONT');
    await sleep(200);
    holder.kill('SIGKILL');
    await new Promise<void>((resolve) => holder.on('close', () => resolve()));
    await sleep(500);
    const after = new OsPublisherLock(path, 'instance-after');
    expect(after.acquire()).toBe(true);
    after.release();
    expect(strayFilesFor(path)).toEqual([]);
  }, 30_000);

  it('process death (SIGKILL) releases the lock — kernel, not cleanup (P0-R19)', async () => {
    const path = lockPath();
    const script = childScript();
    const holder = spawnChild(script, path, 'instance-killed');
    await sleep(1000);
    expect(holder.exitCode).toBeNull();
    holder.kill('SIGKILL');
    await new Promise<void>((resolve) => holder.on('close', () => resolve()));
    // The kernel releases the flock when the holder's fd closes on
    // death; no helper or heartbeat is involved, so it is immediate.
    const next = new OsPublisherLock(path, 'instance-next');
    expect(next.acquire()).toBe(true);
    next.release();
    expect(strayFilesFor(path)).toEqual([]);
  }, 30_000);

  it('no helper-dependent ownership window: no flock process holds the lock for the bot (P0-R19)', async () => {
    const path = lockPath();
    const script = childScript();
    const holder = spawnChild(script, path, 'instance-owner');
    await sleep(1000);
    expect(holder.exitCode).toBeNull();
    // The lock is held by the bot's own fd (flock -n 3, spawnSync,
    // child already exited). No flock helper process may exist for
    // this lock path: killing any flock process must not release it.
    const ps = spawnSync('ps', ['-ef'], { encoding: 'utf8' }).stdout ?? '';
    const flockHolders = ps
      .split('\n')
      .filter((line) => line.includes('flock') && line.includes(path));
    expect(flockHolders).toEqual([]);
    // A contender still cannot acquire, and the owner still holds it.
    const contender = new OsPublisherLock(path, 'instance-contender');
    expect(contender.acquire()).toBe(false);
    holder.kill('SIGKILL');
    await new Promise<void>((resolve) => holder.on('close', () => resolve()));
    const after = new OsPublisherLock(path, 'instance-after');
    expect(after.acquire()).toBe(true);
    after.release();
  }, 30_000);

  it('two processes with different databases cannot both publish — OS lock is DB-independent (P0-R19)', () => {
    // The OS lock does not consult any database at all, so the "separate
    // DBs" case is exactly the two-process exclusivity case: only one
    // holder, regardless of what database each process would use.
    const path = lockPath();
    const a = new OsPublisherLock(path, 'instance-db-1');
    const b = new OsPublisherLock(path, 'instance-db-2');
    expect(a.acquire()).toBe(true);
    expect(b.acquire()).toBe(false);
    a.release();
    expect(b.acquire()).toBe(true);
    b.release();
  });

  it('unavailable flock fails closed: acquire() throws instead of running without a lock (P0-R19)', async () => {
    const path = lockPath();
    const script = childScript();
    const emptyPath = join(tmpdir(), `saber-empty-path-${process.pid}`);
    mkdirSync(emptyPath, { recursive: true });
    paths.push(emptyPath);
    let stderr = '';
    const child = spawnChild(script, path, 'instance-no-flock', { PATH: emptyPath }, 'pipe');
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const code = await new Promise<number | null>((resolve) => {
      child.on('close', (c) => resolve(c));
    });
    // spawn ENOENT is a result, not a throw — the child must surface it
    // as a clear fail-closed error, not exit 2 (lock refused) or 0.
    expect(code).toBe(1);
    expect(stderr).toContain('flock command not found');
    // The lock file may exist (it is created before the flock attempt),
    // but no lock is held: a fresh process can acquire it immediately.
    const after = new OsPublisherLock(path, 'instance-after');
    expect(after.acquire()).toBe(true);
    after.release();
  }, 30_000);

  it('concurrent acquisition: exactly one process acquires, losers do not unlink the winner (P0-R19)', async () => {
    const path = lockPath();
    const script = childScript();
    // P0-R23 flake fix: the old version killed every still-alive child
    // after a fixed 5 s and counted exit code 2. Under load, tsx startup
    // of 8 children can exceed 5 s, so a slow loser was SIGKILLed before
    // it ever attempted acquisition (exit null, counted as -1, not 2)
    // and the `refused >= 7` assertion failed nondeterministically.
    // Instead, wait until 7 children have exited with code 2 (refused),
    // however long their startup takes, and only then kill the one
    // survivor — the winner. The assertion is about outcomes, not about
    // a wall-clock race with process startup.
    const children = Array.from({ length: 8 }, (_, i) =>
      spawnChild(script, path, `instance-child-${i}`),
    );
    const exitCodes = new Map<number, number>();
    for (const [index, child] of children.entries()) {
      child.on('close', (code) => exitCodes.set(index, code ?? -1));
      child.on('error', () => exitCodes.set(index, -1));
    }
    const deadline = Date.now() + 20_000;
    for (;;) {
      const refused = [...exitCodes.values()].filter((code) => code === 2).length;
      if (refused >= 7) break;
      if (Date.now() >= deadline) {
        throw new Error(
          `timed out waiting for 7 refusals (got ${refused}, exits: ${JSON.stringify([...exitCodes.entries()])})`,
        );
      }
      await sleep(100);
    }
    const survivors = children.filter((child, index) => !exitCodes.has(index));
    expect(survivors).toHaveLength(1);
    for (const survivor of survivors) survivor.kill('SIGKILL');
    await Promise.all(
      survivors.map((child) => new Promise<void>((resolve) => child.on('close', () => resolve()))),
    );
    const refused = [...exitCodes.values()].filter((code) => code === 2).length;
    expect(refused).toBe(7);
    // No helper/handshake/claim strays, and the lock file itself remains.
    expect(existsSync(path)).toBe(true);
    expect(strayFilesFor(path)).toEqual([]);
  }, 30_000);
});
