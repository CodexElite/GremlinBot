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

describe('outbox park / reconcile / counts (P1-17, P1-R11, P1-R12)', () => {
  it('parks a pending job as needs_review with a reason; parking a delivered job is a no-op', () => {
    const { outbox, lock, jobId } = buildHarness();
    const epoch = lock.ownershipEpoch!;
    expect(outbox.parkNeedsReview(jobId, 2000, epoch, lock.instanceId, 'delete-failed')).toBe(true);
    expect(outbox.getById(jobId)?.state).toBe('needs_review');
    expect(outbox.listNeedsReviewDashboardEdits()).toEqual([
      { id: jobId, parkedReason: 'delete-failed' },
    ]);
    expect(outbox.parkNeedsReview(jobId, 2001, epoch, lock.instanceId, 'delete-failed')).toBe(
      false,
    );
    const second = outbox.enqueueDashboardEdit(FIXTURES.guildId, 'second', 3000);
    expect(outbox.claimDashboardEdit(second, lock.instanceId, epoch, 3001)).toBe(true);
    expect(outbox.completeDashboardEdit(second, lock.instanceId, epoch, null, 3002)).toBe(true);
    expect(outbox.parkNeedsReview(second, 3003, epoch, lock.instanceId, 'delete-failed')).toBe(
      false,
    );
  });

  it('park fails when the epoch has moved; parked reason stays readable', () => {
    const { db, outbox, lock, jobId } = buildHarness();
    const epoch = lock.ownershipEpoch!;
    takeOver(db);
    expect(outbox.parkNeedsReview(jobId, 2000, epoch, lock.instanceId, 'delete-failed')).toBe(
      false,
    );
    expect(outbox.getById(jobId)?.state).toBe('pending');
    // A park with a stale claimer also fails.
    const second = outbox.enqueueDashboardEdit(FIXTURES.guildId, 'second', 3000);
    expect(outbox.parkNeedsReview(second, 3001, epoch, 'someone-else', 'delete-failed')).toBe(
      false,
    );
  });

  it('reconcileStaleDispatching coalesces a stale job when a pending job already exists', () => {
    const { outbox, lock, jobId } = buildHarness();
    const epoch = lock.ownershipEpoch!;
    // Two jobs: the first claimed (stale after a crash), the second
    // pending (enqueued by a later schedule change).
    expect(outbox.claimDashboardEdit(jobId, lock.instanceId, epoch, 2000)).toBe(true);
    const second = outbox.enqueueDashboardEdit(FIXTURES.guildId, 'second', 3000);
    const result = outbox.reconcileStaleDispatching(4000);
    expect(result).toEqual({ requeued: 0, superseded: 1 });
    // The stale job is preserved as history, not requeued — the
    // unique pending index must never be violated (P1-R11).
    expect(outbox.getById(jobId)?.state).toBe('superseded');
    expect(outbox.getById(jobId)?.claimed_by).toBe(lock.instanceId);
    expect(outbox.getById(second)?.state).toBe('pending');
    expect(outbox.countByKindAndState('dashboard-edit', 'pending')).toBe(1);
  });

  it('reconcileStaleDispatching requeues the newest stale job when no pending job exists', () => {
    const { outbox, lock, jobId } = buildHarness();
    const epoch = lock.ownershipEpoch!;
    expect(outbox.claimDashboardEdit(jobId, lock.instanceId, epoch, 2000)).toBe(true);
    // A second dispatching job (older) — only the newest returns.
    const second = outbox.enqueueDashboardEdit(FIXTURES.guildId, 'second', 3000);
    expect(outbox.claimDashboardEdit(second, lock.instanceId, epoch, 3001)).toBe(true);
    const result = outbox.reconcileStaleDispatching(4000);
    expect(result).toEqual({ requeued: 1, superseded: 1 });
    const newest = outbox.getById(second);
    expect(newest?.state).toBe('pending');
    expect(newest?.claimed_by).toBeNull();
    expect(newest?.claiming_epoch).toBeNull();
    const oldest = outbox.getById(jobId);
    expect(oldest?.state).toBe('superseded');
    expect(outbox.countByKindAndState('dashboard-edit', 'pending')).toBe(1);
    // Idempotent: a second reconcile finds nothing stale.
    expect(outbox.reconcileStaleDispatching(5000)).toEqual({ requeued: 0, superseded: 0 });
  });

  it('resolveNeedsReviewDashboardEdits supersedes parked jobs and preserves them', () => {
    const { outbox, lock, jobId } = buildHarness();
    const epoch = lock.ownershipEpoch!;
    expect(outbox.parkNeedsReview(jobId, 2000, epoch, lock.instanceId, 'delete-failed')).toBe(true);
    expect(outbox.resolveNeedsReviewDashboardEdits(3000)).toBe(1);
    expect(outbox.getById(jobId)?.state).toBe('superseded');
    expect(outbox.listNeedsReviewDashboardEdits()).toEqual([]);
    expect(outbox.resolveNeedsReviewDashboardEdits(3001)).toBe(0);
  });

  it('counts by kind and state', () => {
    const { outbox, lock, jobId } = buildHarness();
    expect(outbox.countByKindAndState('dashboard-edit', 'pending')).toBe(1);
    expect(outbox.countByKindAndState('dashboard-edit', 'needs_review')).toBe(0);
    outbox.parkNeedsReview(jobId, 2000, lock.ownershipEpoch!, lock.instanceId, 'not-configured');
    expect(outbox.countByKindAndState('dashboard-edit', 'pending')).toBe(0);
    expect(outbox.countByKindAndState('dashboard-edit', 'needs_review')).toBe(1);
    expect(outbox.countByKindAndState('dashboard-edit', 'dead')).toBe(0);
    expect(outbox.countByKindAndState('announce', 'pending')).toBe(0);
  });
});

describe('outbox review barriers (P1-R10/R12/R13 follow-up)', () => {
  it('records a barrier visible to the review gate and clears it by reason', () => {
    const { outbox } = buildHarness();
    const id = outbox.recordReviewBarrier(FIXTURES.guildId, 'create-in-progress', 2000);
    expect(typeof id).toBe('number');
    expect(outbox.listNeedsReviewDashboardEdits()).toEqual([
      { id, parkedReason: 'create-in-progress' },
    ]);
    expect(outbox.countByKindAndState('dashboard-edit', 'needs_review')).toBe(1);
    expect(outbox.clearNeedsReviewByReasons(['create-in-progress'], 3000)).toBe(1);
    expect(outbox.getById(id)?.state).toBe('superseded');
    expect(outbox.listNeedsReviewDashboardEdits()).toEqual([]);
    expect(outbox.clearNeedsReviewByReasons(['create-in-progress'], 3001)).toBe(0);
  });

  it('clearing is scoped to the listed reasons; other barriers survive', () => {
    const { outbox } = buildHarness();
    const a = outbox.recordReviewBarrier(FIXTURES.guildId, 'create-in-progress', 2000);
    const b = outbox.recordReviewBarrier(FIXTURES.guildId, 'rebuild-delete-in-progress', 2001);
    expect(outbox.clearNeedsReviewByReasons(['create-in-progress'], 3000)).toBe(1);
    expect(outbox.getById(a)?.state).toBe('superseded');
    expect(outbox.getById(b)?.state).toBe('needs_review');
    expect(outbox.listNeedsReviewDashboardEdits()).toEqual([
      { id: b, parkedReason: 'rebuild-delete-in-progress' },
    ]);
  });

  it('a barrier does not disturb the pending queue', () => {
    const { outbox, jobId } = buildHarness();
    outbox.recordReviewBarrier(FIXTURES.guildId, 'create-in-progress', 2000);
    expect(outbox.getPendingDashboardEdit()?.id).toBe(jobId);
    expect(outbox.countByKindAndState('dashboard-edit', 'pending')).toBe(1);
    expect(outbox.countByKindAndState('dashboard-edit', 'needs_review')).toBe(1);
  });

  it('a barrier survives stale-dispatching reconciliation', () => {
    const { outbox, lock, jobId } = buildHarness();
    outbox.claimDashboardEdit(jobId, lock.instanceId, lock.ownershipEpoch!, 2000);
    const barrierId = outbox.recordReviewBarrier(FIXTURES.guildId, 'create-in-progress', 2001);
    expect(outbox.reconcileStaleDispatching(3000)).toEqual({ requeued: 1, superseded: 0 });
    expect(outbox.getById(barrierId)?.state).toBe('needs_review');
  });
});
