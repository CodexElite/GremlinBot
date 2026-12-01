import { describe, expect, it } from 'vitest';
import { InstanceLock, type Clock } from '../../src/core/instance-lock.js';
import { createTestDb, testLogger } from '../helpers.js';

/**
 * Race-window test (final-review criterion, R2-001.4/5).
 * The verify-then-dispatch window is not atomic: ownership can be lost
 * between a successful verifyOwnership() and the Discord call. The test
 * proves the fencing behaviour that makes the race safe:
 *  1. A dispatcher that re-verifies after a takeover must abort, not dispatch.
 *  2. A job claimed under the old epoch is detectable by epoch mismatch, so
 *     it is left in `dispatching` for the new owner to reconcile (A5) —
 *     never assumed delivered or failed.
 */
describe('race window: ownership verification vs external dispatch', () => {
  it('a dispatch aborted when ownership moved between verify and send', () => {
    const db = createTestDb();
    let now = 1_790_000_000_000;
    let mono = 0;
    const clock: Clock = {
      nowMs: () => now,
      monotonicMs: () => mono,
    };
    const advance = (ms: number): void => {
      now += ms;
      mono += ms;
    };

    const ownerA = new InstanceLock(db, 60, testLogger, clock);
    expect(ownerA.acquire()).toBe(true);
    const claimingEpoch = ownerA.ownershipEpoch;

    // Dispatcher claims a job under epoch A (as outbox_jobs.claiming_epoch).
    db.prepare(
      "INSERT INTO outbox_jobs (idempotency_key, kind, payload, state, claimed_by, claimed_at, claiming_epoch, created_at, updated_at) VALUES ('announce:1', 'announce', '{}', 'dispatching', ?, ?, ?, 0, 0)",
    ).run(ownerA.instanceId, now, claimingEpoch);

    // Verify passes — then ownership is lost (takeover after staleness).
    expect(ownerA.verifyOwnership()).toBe(true);
    advance(61_000);
    const ownerB = new InstanceLock(db, 60, testLogger, clock);
    expect(ownerB.acquire()).toBe(true);

    // Re-verification immediately before dispatch must now fail: abort.
    expect(ownerA.verifyOwnership()).toBe(false);
    expect(ownerA.isLost).toBe(true);

    // The job claimed under the old epoch is still `dispatching`, not
    // delivered and not failed — the new owner reconciles it (A5).
    const job = db
      .prepare('SELECT state, claiming_epoch FROM outbox_jobs WHERE idempotency_key = ?')
      .get('announce:1') as { state: string; claiming_epoch: number };
    expect(job.state).toBe('dispatching');
    expect(job.claiming_epoch).toBe(claimingEpoch);
    expect(job.claiming_epoch).not.toBe(ownerB.ownershipEpoch);
    db.close();
  });

  it('a resumed process that slept past the stale threshold must not dispatch on a pre-suspension heartbeat', () => {
    const db = createTestDb();
    let now = 1_790_000_000_000;
    const mono = 0;
    const clock: Clock = {
      nowMs: () => now,
      monotonicMs: () => mono,
    };
    const ownerA = new InstanceLock(db, 60, testLogger, clock);
    expect(ownerA.acquire()).toBe(true);
    // Wall clock advances 120s while the monotonic clock does not move:
    // the process was suspended (R2-001.7).
    now += 120_000;
    const ownerB = new InstanceLock(db, 60, testLogger, clock);
    expect(ownerB.acquire()).toBe(true);
    // The resumed owner's next heartbeat detects the epoch has moved.
    expect(ownerA.heartbeat()).toBe(false);
    expect(ownerA.isLost).toBe(true);
    db.close();
  });
});
