import { describe, expect, it } from 'vitest';
import { Scheduler } from '../../src/core/scheduler.js';
import type { Logger } from '../../src/core/logger.js';

function recordingLogger(): { logger: Logger; errors: unknown[] } {
  const errors: unknown[] = [];
  const logger = {
    error: (...args: unknown[]) => {
      errors.push(args);
    },
    info: () => undefined,
    warn: () => undefined,
    debug: () => undefined,
    fatal: () => undefined,
    trace: () => undefined,
  } as unknown as Logger;
  return { logger, errors };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('scheduler — job failures (P0-R13)', () => {
  it('catches a synchronous throw: no uncaught exception, error logged', async () => {
    const { logger, errors } = recordingLogger();
    const scheduler = new Scheduler(logger);
    scheduler.register({
      name: 'sync-throw',
      intervalMs: 5,
      run: () => {
        throw new Error('sync boom');
      },
    });
    scheduler.start();
    await sleep(30);
    scheduler.stop();
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(errors)).toContain('sync-throw');
  });

  it('catches an asynchronous rejection: error logged', async () => {
    const { logger, errors } = recordingLogger();
    const scheduler = new Scheduler(logger);
    scheduler.register({
      name: 'async-reject',
      intervalMs: 5,
      run: async () => {
        await sleep(1);
        throw new Error('async boom');
      },
    });
    scheduler.start();
    await sleep(30);
    scheduler.stop();
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(errors)).toContain('async-reject');
  });

  it('a failing critical job reports once to onCriticalFailure; non-critical does not', async () => {
    const { logger } = recordingLogger();
    const criticalFailures: string[] = [];
    const scheduler = new Scheduler(logger, (jobName) => {
      criticalFailures.push(jobName);
    });
    scheduler.register({
      name: 'critical-job',
      intervalMs: 5,
      critical: true,
      run: () => {
        throw new Error('critical boom');
      },
    });
    scheduler.register({
      name: 'ordinary-job',
      intervalMs: 5,
      run: () => {
        throw new Error('ordinary boom');
      },
    });
    scheduler.start();
    await sleep(40);
    scheduler.stop();
    expect(criticalFailures).toEqual(['critical-job']);
  });

  it('a successful job keeps running after another job fails', async () => {
    const { logger } = recordingLogger();
    const scheduler = new Scheduler(logger);
    let successes = 0;
    scheduler.register({
      name: 'failing',
      intervalMs: 5,
      run: () => {
        throw new Error('boom');
      },
    });
    scheduler.register({
      name: 'ok',
      intervalMs: 5,
      run: () => {
        successes += 1;
      },
    });
    scheduler.start();
    await sleep(30);
    scheduler.stop();
    expect(successes).toBeGreaterThanOrEqual(1);
  });

  it('duplicate job names are rejected', () => {
    const { logger } = recordingLogger();
    const scheduler = new Scheduler(logger);
    scheduler.register({ name: 'dup', intervalMs: 1000, run: () => undefined });
    expect(() =>
      scheduler.register({ name: 'dup', intervalMs: 1000, run: () => undefined }),
    ).toThrow(/duplicate job name/);
    scheduler.stop();
  });
});
