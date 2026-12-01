import { describe, expect, it, vi } from 'vitest';
import { ShutdownManager } from '../../src/core/lifecycle.js';
import { createLogger } from '../../src/core/logger.js';
import { Writable } from 'node:stream';

const sink = new Writable({ write: (_chunk, _encoding, cb) => cb() });
const logger = createLogger('silent', sink);

function manager(overrides: Partial<Parameters<typeof ShutdownManager>[0]> = {}) {
  const exits: number[] = [];
  const mgr = new ShutdownManager({
    logger,
    steps: [],
    isLost: () => false,
    exit: (code) => {
      exits.push(code);
    },
    ...overrides,
  });
  return { mgr, exits };
}

describe('ShutdownManager (P0-R18)', () => {
  it('shutdown is idempotent: the first call wins, later calls are no-ops', async () => {
    const { mgr, exits } = manager({
      steps: [{ name: 'a', run: vi.fn() }],
    });
    await mgr.shutdown('first');
    await mgr.shutdown('second');
    expect(exits).toEqual([0]);
    expect(mgr.isShuttingDown).toBe(true);
  });

  it('a critical shutdown marks ownership lost and exits non-zero', async () => {
    let lost = false;
    const { mgr, exits } = manager({
      markLost: () => {
        lost = true;
      },
      isLost: () => lost,
    });
    await mgr.shutdown('scheduler-critical-failure', true);
    expect(lost).toBe(true);
    expect(exits).toEqual([1]);
  });

  it('a critical shutdown exits non-zero even when ownership was never acquired', async () => {
    const { mgr, exits } = manager();
    await mgr.shutdown('fatal-startup-error', true);
    expect(exits).toEqual([1]);
  });

  it('a non-critical shutdown exits zero when ownership was not lost', async () => {
    const { mgr, exits } = manager();
    await mgr.shutdown('SIGTERM');
    expect(exits).toEqual([0]);
  });

  it('a non-critical shutdown exits non-zero when ownership was lost', async () => {
    const { mgr, exits } = manager({ isLost: () => true });
    await mgr.shutdown('SIGTERM');
    expect(exits).toEqual([1]);
  });

  it('cleanup is best effort: one throwing step does not skip the rest', async () => {
    const ran: string[] = [];
    const { mgr, exits } = manager({
      steps: [
        {
          name: 'throws',
          run: () => {
            ran.push('throws');
            throw new Error('boom');
          },
        },
        {
          name: 'after',
          run: () => {
            ran.push('after');
          },
        },
        {
          name: 'async-throws',
          run: async () => {
            ran.push('async-throws');
            throw new Error('boom async');
          },
        },
        {
          name: 'last',
          run: () => {
            ran.push('last');
          },
        },
      ],
    });
    await mgr.shutdown('test');
    expect(ran).toEqual(['throws', 'after', 'async-throws', 'last']);
    expect(exits).toEqual([0]);
  });

  it('a failing markLost or fatal-health write does not prevent cleanup or exit', async () => {
    const ran: string[] = [];
    const { mgr, exits } = manager({
      markLost: () => {
        throw new Error('markLost boom');
      },
      writeFatalHealth: () => {
        throw new Error('health boom');
      },
      steps: [
        {
          name: 'cleanup',
          run: () => {
            ran.push('cleanup');
          },
        },
      ],
    });
    await mgr.shutdown('critical', true);
    expect(ran).toEqual(['cleanup']);
    expect(exits).toEqual([1]);
  });

  it('isShuttingDown is false before shutdown and true after', async () => {
    const { mgr } = manager();
    expect(mgr.isShuttingDown).toBe(false);
    await mgr.shutdown('SIGTERM');
    expect(mgr.isShuttingDown).toBe(true);
  });
});
