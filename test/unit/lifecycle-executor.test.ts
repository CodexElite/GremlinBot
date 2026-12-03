import { describe, expect, it } from 'vitest';
import { ExecutorStoppedError, LifecycleExecutor } from '../../src/modules/dashboard/executor.js';

/**
 * Shared serialized lifecycle execution boundary (Issue #9, P1-R10).
 * At most one operation runs at a time; shutdown drains the
 * in-flight operation and rejects queued work instead of starting it.
 */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('lifecycle executor — serialization (P1-R10)', () => {
  it('two concurrent operations never overlap', async () => {
    const executor = new LifecycleExecutor();
    let concurrent = 0;
    let maxConcurrent = 0;
    const op = async (ms: number): Promise<void> => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await sleep(ms);
      concurrent -= 1;
    };
    await Promise.all([executor.run(() => op(20)), executor.run(() => op(20))]);
    expect(maxConcurrent).toBe(1);
  });

  it('a queued operation waits for the in-flight one and then runs', async () => {
    const executor = new LifecycleExecutor();
    const order: string[] = [];
    const first = executor.run(async () => {
      await sleep(10);
      order.push('first');
    });
    const second = executor.run(async () => {
      order.push('second');
    });
    await Promise.all([first, second]);
    expect(order).toEqual(['first', 'second']);
  });

  it('run after stop throws immediately and starts nothing', async () => {
    const executor = new LifecycleExecutor();
    await executor.stop();
    let ran = false;
    await expect(
      executor.run(async () => {
        ran = true;
      }),
    ).rejects.toBeInstanceOf(ExecutorStoppedError);
    expect(ran).toBe(false);
  });
});

describe('lifecycle executor — shutdown drain (P1-R10)', () => {
  it('stop() waits for the in-flight operation to finish', async () => {
    // Deterministic (Issue #11 follow-up): the old version used
    // fixed 5/10/30 ms sleeps and flaked once under full-suite load
    // — a wall-clock assumption, not a behaviour bug. The operation
    // now waits on a gate the test controls, so "stop() has not
    // resolved yet" is provable without any sleep: the gate is still
    // pending, and stop() can only resolve once the operation
    // finishes, which requires the gate. A few microtask flushes let
    // already-scheduled continuations run; nothing on this path is
    // time-based.
    const executor = new LifecycleExecutor();
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    let finished = false;
    const op = executor.run(async () => {
      await gate;
      finished = true;
    });
    // Let the operation start (it runs synchronously to its first
    // await inside run(), so this flush is belt-and-braces).
    await Promise.resolve();
    let stopResolved = false;
    const stop = executor.stop();
    void stop.then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(stopResolved).toBe(false);
    resolveGate();
    await stop;
    expect(finished).toBe(true);
    expect(stopResolved).toBe(true);
    await op;
  });

  it('stop() rejects queued work instead of running it', async () => {
    const executor = new LifecycleExecutor();
    const order: string[] = [];
    const first = executor.run(async () => {
      await sleep(20);
      order.push('first');
    });
    await sleep(5);
    const queued = executor.run(async () => {
      order.push('queued');
    });
    const stop = executor.stop();
    await expect(queued).rejects.toBeInstanceOf(ExecutorStoppedError);
    await stop;
    await first;
    expect(order).toEqual(['first']);
  });

  it('beginStop() from inside a running operation does not deadlock the drain', async () => {
    const executor = new LifecycleExecutor();
    // The ownership-loss path calls beginStop() from inside the
    // operation, then the shutdown path drains from outside it.
    const op = executor.run(async () => {
      await sleep(5);
      executor.beginStop();
      await sleep(5);
      return 'done';
    });
    await expect(op).resolves.toBe('done');
    await executor.drain();
    await expect(executor.run(async () => undefined)).rejects.toBeInstanceOf(ExecutorStoppedError);
  });

  it('stop() with nothing in flight resolves immediately', async () => {
    const executor = new LifecycleExecutor();
    await executor.stop();
    expect(executor.isStopped).toBe(true);
  });
});

describe('lifecycle executor — mutual exclusion (P1-R10 follow-up)', () => {
  it('a new run cannot barge in ahead of a queued waiter', async () => {
    // Regression for the release-then-wake gap: the first corrective
    // set locked=false before waking the waiter, so a run arriving
    // in the gap acquired the lock and then the resumed waiter set
    // locked=true without rechecking — two operations overlapping.
    // Ownership is now transferred directly, so the barging run must
    // queue behind the waiter. The microtask order here is
    // deterministic: resolving the gate queues A's continuation ahead
    // of this test's continuation, and A's release queues B's
    // continuation behind it — so the barging run() below executes
    // after A's release and before B resumes.
    const executor = new LifecycleExecutor();
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    const order: string[] = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    const track = async (name: string): Promise<void> => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      order.push(name);
      await Promise.resolve();
      concurrent -= 1;
    };
    const a = executor.run(async () => {
      await gate;
    });
    const b = executor.run(() => track('b'));
    resolveGate();
    await Promise.resolve();
    const c = executor.run(() => track('c'));
    await Promise.all([a, b, c]);
    expect(order).toEqual(['b', 'c']);
    expect(maxConcurrent).toBe(1);
  });

  it('stop() rejects a queued waiter and still waits for the in-flight operation', async () => {
    const executor = new LifecycleExecutor();
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    let waiterRan = false;
    const a = executor.run(() => gate);
    const b = executor.run(async () => {
      waiterRan = true;
    });
    // Silence the expected rejection (asserted below).
    void b.catch(() => undefined);
    let stopResolved = false;
    const stopping = executor.stop();
    void stopping.then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    // The waiter was rejected, but stop() is still waiting on A.
    expect(stopResolved).toBe(false);
    await expect(b).rejects.toBeInstanceOf(ExecutorStoppedError);
    resolveGate();
    await stopping;
    expect(stopResolved).toBe(true);
    expect(waiterRan).toBe(false);
    await expect(executor.run(async () => 'x')).rejects.toBeInstanceOf(ExecutorStoppedError);
    await a;
  });
});
