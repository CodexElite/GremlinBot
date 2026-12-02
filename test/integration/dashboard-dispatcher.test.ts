import { describe, expect, it } from 'vitest';
import { createTestDb, testLogger, FIXTURES } from '../helpers.js';
import { InstanceLock } from '../../src/core/instance-lock.js';
import { SettingsService } from '../../src/config/settings-service.js';
import { SettingsRepository } from '../../src/db/repositories/settings-repository.js';
import { AuditRepository } from '../../src/db/repositories/audit-repository.js';
import { DashboardStateRepository } from '../../src/db/repositories/dashboard-state-repository.js';
import { OutboxRepository } from '../../src/db/repositories/outbox-repository.js';
import { ScheduleInstancesRepository } from '../../src/db/repositories/schedule-instances-repository.js';
import { ScheduleSlotsRepository } from '../../src/db/repositories/schedule-slots-repository.js';
import { ScheduleService } from '../../src/modules/schedule/schedule-service.js';
import { DashboardDispatcher } from '../../src/modules/dashboard/dispatcher.js';
import { DashboardLifecycle } from '../../src/modules/dashboard/lifecycle.js';
import { FakeDashboardGateway } from '../fakes/dashboard-gateway.js';

/**
 * Dashboard dispatcher integration tests (Slice 3; plan P1-08, P1-09,
 * P1-17, P1-19, P1-20). Real database, real instance lock (acquired),
 * real schedule service and lifecycle, fake Discord gateway.
 */

const GUILD_ID = FIXTURES.guildId;
const CHANNEL_ID = FIXTURES.channelId;
const BOT_ID = '999999999999999999';
const NOW = Date.UTC(2026, 11, 7, 17, 0);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function buildHarness(opts: { channelConfigured?: boolean } = {}) {
  const db = createTestDb();
  const audit = new AuditRepository(db);
  const settings = new SettingsService(new SettingsRepository(db), audit, testLogger);
  const lock = new InstanceLock(db, 60, testLogger);
  expect(lock.acquire()).toBe(true);
  const gateway = new FakeDashboardGateway(BOT_ID);
  const dashboardState = new DashboardStateRepository(db);
  const outbox = new OutboxRepository(db);
  const instances = new ScheduleInstancesRepository(db);
  const schedule = new ScheduleService(db, {
    slots: new ScheduleSlotsRepository(db),
    instances,
    dashboardState,
    outbox,
    audit,
    settings,
    clock: { now: () => NOW },
    logger: testLogger,
    guildId: GUILD_ID,
  });
  const lifecycle = new DashboardLifecycle({
    dashboardState,
    audit,
    settings,
    schedule,
    gateway,
    lock,
    clock: { now: () => NOW },
    logger: testLogger,
    guildId: GUILD_ID,
  });
  const lostCalls: { jobId?: number; reason: string }[] = [];
  const dispatcher = new DashboardDispatcher({
    lifecycle,
    outbox,
    audit,
    lock,
    clock: { now: () => NOW },
    logger: testLogger,
    onOwnershipLost: (detail) => {
      lostCalls.push(detail);
    },
  });
  const owner = { id: FIXTURES.ownerId, tier: 'owner' as const };
  if (opts.channelConfigured !== false) {
    settings.set('dashboard_channel_id', CHANNEL_ID, owner);
  }
  schedule.createSlot({ weekday: 1, localTime: '19:00', title: 'Test Stream' }, owner);
  schedule.materialize();
  return {
    db,
    settings,
    lock,
    gateway,
    schedule,
    lifecycle,
    dispatcher,
    outbox,
    dashboardState,
    instances,
    owner,
    lostCalls,
  };
}

describe('dashboard dispatcher — dispatch cycle (P1-08, P1-19)', () => {
  it('poll dispatches the pending job end to end and marks it delivered', async () => {
    const { dispatcher, outbox, gateway, dashboardState } = buildHarness();
    const job = outbox.getPendingDashboardEdit();
    expect(job).toBeDefined();
    dispatcher.start();
    await dispatcher.poll();
    expect(outbox.getById(job!.id)?.state).toBe('delivered');
    expect(outbox.getById(job!.id)?.result_message_id).toBe('1000');
    expect(gateway.callsOf('send')).toHaveLength(1);
    expect(dashboardState.get(GUILD_ID)?.message_id).toBe('1000');
    expect(dispatcher.getJobCounts()).toEqual({ pending: 0, needsReview: 0, dead: 0 });
  });

  it('a hash-equal job completes as delivered with no Discord edit', async () => {
    const { dispatcher, outbox, gateway } = buildHarness();
    dispatcher.start();
    await dispatcher.poll();
    outbox.enqueueDashboardEdit(GUILD_ID, 'test-noop', NOW);
    await dispatcher.poll();
    expect(gateway.callsOf('send')).toHaveLength(1);
    expect(gateway.callsOf('edit')).toHaveLength(0);
    expect(dispatcher.getJobCounts()).toEqual({ pending: 0, needsReview: 0, dead: 0 });
  });

  it('a change during dispatch enqueues exactly one follow-up, drained in the same cycle', async () => {
    const { dispatcher, outbox, gateway, schedule, owner } = buildHarness();
    dispatcher.start();
    await dispatcher.poll();
    // Job 1: a new instance changes the hash.
    schedule.addInstance({ startUtcMs: Date.UTC(2026, 11, 10, 0, 0), title: 'First Extra' }, owner);
    // During job 1's edit, another change lands (job 2).
    let editCount = 0;
    const originalEdit = gateway.editMessage.bind(gateway);
    gateway.editMessage = async (channelId, messageId, body) => {
      editCount += 1;
      if (editCount === 1) {
        schedule.addInstance(
          { startUtcMs: Date.UTC(2026, 11, 11, 0, 0), title: 'Second Extra' },
          owner,
        );
      }
      return originalEdit(channelId, messageId, body);
    };
    await dispatcher.poll();
    expect(dispatcher.getJobCounts()).toEqual({ pending: 0, needsReview: 0, dead: 0 });
    expect(gateway.callsOf('edit')).toHaveLength(2);
    expect(gateway.callsOf('send')).toHaveLength(1);
    expect(outbox.countByState('delivered')).toBe(3);
  });

  it('wake() dispatches a pending job immediately, without a manual poll', async () => {
    const { dispatcher, outbox, gateway, schedule, owner } = buildHarness();
    dispatcher.start();
    await dispatcher.poll();
    schedule.addInstance({ startUtcMs: Date.UTC(2026, 11, 10, 0, 0), title: 'Woken Extra' }, owner);
    dispatcher.wake();
    await sleep(20);
    expect(gateway.callsOf('edit')).toHaveLength(1);
    expect(outbox.countByState('delivered')).toBe(2);
  });

  it('an ambiguous edit parks the job as needs_review, visible in /status counts', async () => {
    const { dispatcher, outbox, gateway, schedule, owner } = buildHarness();
    dispatcher.start();
    await dispatcher.poll();
    schedule.addInstance(
      { startUtcMs: Date.UTC(2026, 11, 10, 0, 0), title: 'Ambiguous Extra' },
      owner,
    );
    gateway.failNext('edit', new Error('fetch failed'));
    await dispatcher.poll();
    expect(dispatcher.getJobCounts()).toEqual({ pending: 0, needsReview: 1, dead: 0 });
    expect(outbox.countByState('delivered')).toBe(1);
  });
});

describe('dashboard dispatcher — serialization (P1-09)', () => {
  it('two concurrent polls run one cycle: the job is dispatched exactly once', async () => {
    const { dispatcher, outbox, gateway, schedule, owner } = buildHarness();
    dispatcher.start();
    await dispatcher.poll();
    schedule.addInstance(
      { startUtcMs: Date.UTC(2026, 11, 10, 0, 0), title: 'Serialized Extra' },
      owner,
    );
    let concurrentEdits = 0;
    let maxConcurrentEdits = 0;
    const originalEdit = gateway.editMessage.bind(gateway);
    gateway.editMessage = async (channelId, messageId, body) => {
      concurrentEdits += 1;
      maxConcurrentEdits = Math.max(maxConcurrentEdits, concurrentEdits);
      await sleep(20);
      try {
        return await originalEdit(channelId, messageId, body);
      } finally {
        concurrentEdits -= 1;
      }
    };
    await Promise.all([dispatcher.poll(), dispatcher.poll()]);
    expect(gateway.callsOf('edit')).toHaveLength(1);
    expect(maxConcurrentEdits).toBe(1);
    expect(outbox.countByState('delivered')).toBe(2);
  });
});

describe('dashboard dispatcher — epoch fencing (P1-19)', () => {
  it('ownership lost between dispatch and completion cannot mark the job delivered', async () => {
    const { dispatcher, outbox, gateway, schedule, owner, db, lostCalls } = buildHarness();
    dispatcher.start();
    await dispatcher.poll();
    schedule.addInstance(
      { startUtcMs: Date.UTC(2026, 11, 10, 0, 0), title: 'Fencing Extra' },
      owner,
    );
    const job = outbox.getPendingDashboardEdit();
    expect(job).toBeDefined();
    // Another process takes over mid-edit.
    const originalEdit = gateway.editMessage.bind(gateway);
    gateway.editMessage = async (channelId, messageId, body) => {
      db.prepare(
        "UPDATE instance_lock SET owner_instance_id = 'other-process', ownership_epoch = ownership_epoch + 1 WHERE id = 1",
      ).run();
      return originalEdit(channelId, messageId, body);
    };
    await dispatcher.poll();
    expect(lostCalls).toEqual([{ jobId: job!.id, reason: 'complete-epoch-mismatch' }]);
    // The job is NOT delivered — it stays dispatching for the new
    // owner to reconcile (R2-001.5). The edit itself did go through
    // (at-most-one-visible-change), which is the accepted outcome.
    expect(outbox.getById(job!.id)?.state).toBe('dispatching');
    expect(gateway.callsOf('edit')).toHaveLength(1);
    // The dispatcher stopped: a further poll does nothing.
    await dispatcher.poll();
    expect(gateway.callsOf('edit')).toHaveLength(1);
  });

  it('a job left dispatching by a dead process is requeued to pending on start', async () => {
    const { dispatcher, outbox, lock, gateway } = buildHarness();
    const job = outbox.getPendingDashboardEdit();
    expect(job).toBeDefined();
    expect(outbox.claimDashboardEdit(job!.id, lock.instanceId, lock.ownershipEpoch!, NOW)).toBe(
      true,
    );
    expect(outbox.getById(job!.id)?.state).toBe('dispatching');
    dispatcher.start();
    expect(outbox.getById(job!.id)?.state).toBe('pending');
    expect(outbox.getById(job!.id)?.claimed_by).toBeNull();
    await dispatcher.poll();
    expect(outbox.getById(job!.id)?.state).toBe('delivered');
    expect(gateway.callsOf('send')).toHaveLength(1);
  });
});

describe('dashboard dispatcher — tick (P1-20)', () => {
  it('the tick regenerates from DB state even with no job (lost-enqueue fallback)', async () => {
    const { dispatcher, gateway, instances } = buildHarness();
    dispatcher.start();
    await dispatcher.poll();
    // A mutation whose enqueue was lost: the instance exists in the
    // DB, but no dashboard-edit job was created for it.
    instances.create(
      {
        slotId: null,
        origin: 'additional',
        startUtcMs: Date.UTC(2026, 11, 10, 0, 0),
        title: 'Sneaky Broadcast',
        category: null,
        note: null,
        createdBy: null,
      },
      NOW,
    );
    expect(dispatcher.getJobCounts().pending).toBe(0);
    await dispatcher.tick();
    expect(gateway.callsOf('edit')).toHaveLength(1);
    expect(gateway.callsOf('send')).toHaveLength(1);
  });

  it('the tick with no channel configured does not throw and makes no call', async () => {
    const { dispatcher, gateway } = buildHarness({ channelConfigured: false });
    dispatcher.start();
    await dispatcher.tick();
    expect(gateway.calls).toHaveLength(0);
  });
});
