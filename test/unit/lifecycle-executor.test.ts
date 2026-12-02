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
    const executor = new LifecycleExecutor();
    let finished = false;
    const op = executor.run(async () => {
      await sleep(30);
      finished = true;
    });
    // Let the operation start.
    await sleep(5);
    const stop = executor.stop();
    // stop() must not resolve before the operation finishes.
    let stopResolved = false;
    void stop.then(() => {
      stopResolved = true;
    });
    await sleep(10);
    expect(finished).toBe(false);
    expect(stopResolved).toBe(false);
    await stop;
    expect(finished).toBe(true);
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
