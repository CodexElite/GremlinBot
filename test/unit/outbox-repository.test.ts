import { describe, expect, it } from 'vitest';
import { createTestDb, testLogger, FIXTURES } from '../helpers.js';
import { InstanceLock } from '../../src/core/instance-lock.js';
import { OutboxRepository } from '../../src/db/repositories/outbox-repository.js';

/**
 * Outbox claim/complete/park/reset unit tests (Slice 3, P1-19).
 * The conditional claim and completion read the current epoch/owner
 * from `instance_lock`, so the tests hold a real acquired lock.
 */

function buildHarness() {
  const db = createTestDb();
  const outbox = new OutboxRepository(db);
  const lock = new InstanceLock(db, 60, testLogger);
  expect(lock.acquire()).toBe(true);
  const jobId = outbox.enqueueDashboardEdit(FIXTURES.guildId, 'test', 1000);
  return { db, outbox, lock, jobId };
}

function takeOver(db: ReturnType<typeof createTestDb>): void {
  db.prepare(
    "UPDATE instance_lock SET owner_instance_id = 'other-process', ownership_epoch = ownership_epoch + 1 WHERE id = 1",
  ).run();
}

describe('outbox claim / complete (P1-19)', () => {
  it('claims a pending job and completes it while the epoch is current', () => {
    const { outbox, lock, jobId } = buildHarness();
    expect(outbox.claimDashboardEdit(jobId, lock.instanceId, lock.ownershipEpoch!, 2000)).toBe(
      true,
    );
    const claimed = outbox.getById(jobId);
    expect(claimed?.state).toBe('dispatching');
    expect(claimed?.claimed_by).toBe(lock.instanceId);
    expect(claimed?.claiming_epoch).toBe(lock.ownershipEpoch);
    expect(
      outbox.completeDashboardEdit(jobId, lock.instanceId, lock.ownershipEpoch!, '1000', 3000),
    ).toBe(true);
    expect(outbox.getById(jobId)?.state).toBe('delivered');
    expect(outbox.getById(jobId)?.result_message_id).toBe('1000');
  });

  it('a second claim of the same job fails', () => {
    const { outbox, lock, jobId } = buildHarness();
    expect(outbox.claimDashboardEdit(jobId, lock.instanceId, lock.ownershipEpoch!, 2000)).toBe(
      true,
    );
    expect(outbox.claimDashboardEdit(jobId, lock.instanceId, lock.ownershipEpoch!, 2001)).toBe(
      false,
    );
  });

  it('a claim fails when ownership has already moved', () => {
    const { db, outbox, lock, jobId } = buildHarness();
    takeOver(db);
    expect(outbox.claimDashboardEdit(jobId, lock.instanceId, lock.ownershipEpoch!, 2000)).toBe(
      false,
    );
    expect(outbox.getById(jobId)?.state).toBe('pending');
  });

  it('completion fails when the epoch moved after the claim', () => {
    const { db, outbox, lock, jobId } = buildHarness();
    expect(outbox.claimDashboardEdit(jobId, lock.instanceId, lock.ownershipEpoch!, 2000)).toBe(
      true,
    );
    takeOver(db);
    expect(
      outbox.completeDashboardEdit(jobId, lock.instanceId, lock.ownershipEpoch!, '1000', 3000),
    ).toBe(false);
    expect(outbox.getById(jobId)?.state).toBe('dispatching');
  });

  it('completion fails for a different claimer', () => {
    const { outbox, lock, jobId } = buildHarness();
    expect(outbox.claimDashboardEdit(jobId, lock.instanceId, lock.ownershipEpoch!, 2000)).toBe(
      true,
    );
    expect(
      outbox.completeDashboardEdit(jobId, 'someone-else', lock.ownershipEpoch!, '1000', 3000),
    ).toBe(false);
    expect(outbox.getById(jobId)?.state).toBe('dispatching');
  });

  it('completion fails for a job that was never claimed', () => {
    const { outbox, lock, jobId } = buildHarness();
    expect(
      outbox.completeDashboardEdit(jobId, lock.instanceId, lock.ownershipEpoch!, '1000', 3000),
    ).toBe(false);
  });
});

describe('outbox park / requeue / counts (P1-17, P1-21)', () => {
  it('parks a pending job as needs_review; parking a delivered job is a no-op', () => {
    const { outbox, lock, jobId } = buildHarness();
    expect(outbox.parkNeedsReview(jobId, 2000)).toBe(true);
    expect(outbox.getById(jobId)?.state).toBe('needs_review');
    expect(outbox.parkNeedsReview(jobId, 2001)).toBe(false);
    const second = outbox.enqueueDashboardEdit(FIXTURES.guildId, 'second', 3000);
    expect(outbox.claimDashboardEdit(second, lock.instanceId, lock.ownershipEpoch!, 3001)).toBe(
      true,
    );
    expect(
      outbox.completeDashboardEdit(second, lock.instanceId, lock.ownershipEpoch!, null, 3002),
    ).toBe(true);
    expect(outbox.parkNeedsReview(second, 3003)).toBe(false);
  });

  it('requeues dispatching jobs to pending and clears the claim', () => {
    const { outbox, lock, jobId } = buildHarness();
    expect(outbox.claimDashboardEdit(jobId, lock.instanceId, lock.ownershipEpoch!, 2000)).toBe(
      true,
    );
    expect(outbox.requeueDispatching(3000)).toBe(1);
    const requeued = outbox.getById(jobId);
    expect(requeued?.state).toBe('pending');
    expect(requeued?.claimed_by).toBeNull();
    expect(requeued?.claiming_epoch).toBeNull();
    expect(outbox.requeueDispatching(3001)).toBe(0);
  });

  it('counts by kind and state', () => {
    const { outbox, jobId } = buildHarness();
    expect(outbox.countByKindAndState('dashboard-edit', 'pending')).toBe(1);
    expect(outbox.countByKindAndState('dashboard-edit', 'needs_review')).toBe(0);
    outbox.parkNeedsReview(jobId, 2000);
    expect(outbox.countByKindAndState('dashboard-edit', 'pending')).toBe(0);
    expect(outbox.countByKindAndState('dashboard-edit', 'needs_review')).toBe(1);
    expect(outbox.countByKindAndState('dashboard-edit', 'dead')).toBe(0);
    expect(outbox.countByKindAndState('announce', 'pending')).toBe(0);
  });
});
