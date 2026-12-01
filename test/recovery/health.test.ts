import { describe, expect, it } from 'vitest';
import { evaluateHealth, type HealthSignal } from '../../src/core/health.js';

function signal(overrides: Partial<HealthSignal> = {}): HealthSignal {
  return {
    updatedAt: Date.now(),
    instanceId: 'test-instance',
    dbOk: true,
    lockOwned: true,
    lockEpoch: 1,
    discordConnected: true,
    eventSub: 'not_implemented',
    uptimeSeconds: 60,
    fatal: false,
    ...overrides,
  };
}

describe('health evaluation (R2-008)', () => {
  it('a fresh, healthy signal passes', () => {
    expect(evaluateHealth(signal()).healthy).toBe(true);
  });

  it('a signal older than 30 seconds fails', () => {
    const stale = signal({ updatedAt: Date.now() - 31_000 });
    const result = evaluateHealth(stale);
    expect(result.healthy).toBe(false);
    expect(result.reason).toMatch(/stale/);
  });

  it('a failed database check fails', () => {
    expect(evaluateHealth(signal({ dbOk: false })).healthy).toBe(false);
  });

  it('a container that lost lock ownership must not report healthy as a publisher', () => {
    const result = evaluateHealth(signal({ lockOwned: false, lockEpoch: null }));
    expect(result.healthy).toBe(false);
    expect(result.reason).toMatch(/lock/);
  });

  it('a fatal state fails', () => {
    expect(evaluateHealth(signal({ fatal: true })).healthy).toBe(false);
  });
});
