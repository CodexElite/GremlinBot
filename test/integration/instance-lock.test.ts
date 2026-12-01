import { describe, expect, it } from 'vitest';
import { InstanceLock, type Clock } from '../../src/core/instance-lock.js';
import { createTestDb, testLogger } from '../helpers.js';

function controllableClock(startMs = 1_790_000_000_000): {
  clock: Clock;
  advance: (ms: number) => void;
} {
  let now = startMs;
  let mono = 0;
  return {
    clock: {
      nowMs: () => now,
      monotonicMs: () => mono,
    },
    advance: (ms: number) => {
      now += ms;
      mono += ms;
    },
  };
}

describe('instance lock — DB epoch fencing (R2-001)', () => {
  it('first instance acquires; second instance against the same database does not', () => {
    const db = createTestDb();
    const a = new InstanceLock(db, 60, testLogger);
    const b = new InstanceLock(db, 60, testLogger);
    expect(a.acquire()).toBe(true);
    expect(b.acquire()).toBe(false);
    expect(a.isOwner).toBe(true);
    expect(b.isOwner).toBe(false);
    db.close();
  });

  it('a stale lock (no heartbeat for the threshold) may be taken over, with a higher epoch', () => {
    const db = createTestDb();
    const { clock, advance } = controllableClock();
    const a = new InstanceLock(db, 60, testLogger, clock);
    expect(a.acquire()).toBe(true);
    const epochA = a.ownershipEpoch;
    advance(61_000); // Owner goes silent past the stale threshold.
    const b = new InstanceLock(db, 60, testLogger, clock);
    expect(b.acquire()).toBe(true);
    expect(b.ownershipEpoch).toBeGreaterThan(epochA ?? 0);
    // The old owner's heartbeat now fails: proof of loss, not a transient error.
    expect(a.heartbeat()).toBe(false);
    expect(a.isLost).toBe(true);
    db.close();
  });

  it('heartbeat within the threshold keeps ownership', () => {
    const db = createTestDb();
    const { clock, advance } = controllableClock();
    const a = new InstanceLock(db, 60, testLogger, clock);
    expect(a.acquire()).toBe(true);
    advance(15_000);
    expect(a.heartbeat()).toBe(true);
    expect(a.isOwner).toBe(true);
    db.close();
  });

  it('verifyOwnership fails after a takeover, and loss is terminal (no silent re-acquire)', () => {
    const db = createTestDb();
    const { clock, advance } = controllableClock();
    const a = new InstanceLock(db, 60, testLogger, clock);
    expect(a.acquire()).toBe(true);
    advance(61_000);
    const b = new InstanceLock(db, 60, testLogger, clock);
    expect(b.acquire()).toBe(true);
    expect(a.verifyOwnership()).toBe(false);
    expect(a.isLost).toBe(true);
    // A lost process must not dispatch: verifyOwnership stays false.
    expect(a.verifyOwnership()).toBe(false);
    db.close();
  });

  it('a terminally lost instance cannot re-acquire, even after the lock frees (P0-R11)', () => {
    const db = createTestDb();
    const { clock, advance } = controllableClock();
    const a = new InstanceLock(db, 60, testLogger, clock);
    expect(a.acquire()).toBe(true);
    advance(61_000);
    const b = new InstanceLock(db, 60, testLogger, clock);
    expect(b.acquire()).toBe(true);
    expect(a.heartbeat()).toBe(false);
    expect(a.isLost).toBe(true);
    // The lock is now stale again — a fresh process could take it, but
    // the lost instance must not.
    advance(61_000);
    expect(a.acquire()).toBe(false);
    expect(a.isOwner).toBe(false);
    expect(a.isLost).toBe(true);
    const c = new InstanceLock(db, 60, testLogger, clock);
    expect(c.acquire()).toBe(true);
    db.close();
  });

  it('release clears local ownership state (P0-R11)', () => {
    const db = createTestDb();
    const a = new InstanceLock(db, 60, testLogger);
    expect(a.acquire()).toBe(true);
    expect(a.isOwner).toBe(true);
    a.release();
    expect(a.isOwner).toBe(false);
    expect(a.ownershipEpoch).toBeUndefined();
    expect(a.heartbeat()).toBe(false);
    expect(a.verifyOwnership()).toBe(false);
    // A released (not lost) instance may acquire again fresh.
    expect(a.acquire()).toBe(true);
    expect(a.isOwner).toBe(true);
    db.close();
  });

  it('acquired epoch matches the database row atomically (P0-R11)', () => {
    const db = createTestDb();
    const a = new InstanceLock(db, 60, testLogger);
    expect(a.acquire()).toBe(true);
    const row = db.prepare('SELECT ownership_epoch FROM instance_lock WHERE id = 1').get() as {
      ownership_epoch: number;
    };
    expect(a.ownershipEpoch).toBe(row.ownership_epoch);
    db.close();
  });

  it('release frees the lock for a fresh process', () => {
    const db = createTestDb();
    const a = new InstanceLock(db, 60, testLogger);
    expect(a.acquire()).toBe(true);
    a.release();
    const b = new InstanceLock(db, 60, testLogger);
    expect(b.acquire()).toBe(true);
    db.close();
  });
});
