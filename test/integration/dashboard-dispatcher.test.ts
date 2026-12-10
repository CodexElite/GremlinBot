import { mkdtempSync } from 'node:fs';
import { renameSync as nodeRenameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createTestDb,
  makeTestDashboardCleanup,
  makeTestTombstones,
  testLogger,
  FIXTURES,
} from '../helpers.js';
import { InstanceLock } from '../../src/core/instance-lock.js';
import { loadTombstoneKeys, nodeTombstoneFs, TombstoneStore } from '../../src/core/tombstones.js';
import type { TombstoneFs } from '../../src/core/tombstones.js';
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

function buildHarness(
  opts: { channelConfigured?: boolean; ready?: boolean; tombstones?: TombstoneStore } = {},
) {
  const db = createTestDb();
  const audit = new AuditRepository(db);
  const settings = new SettingsService(db, new SettingsRepository(db), audit, testLogger);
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
  // Slice 5: ONE keyed tombstone store shared by the lifecycle and
  // the dispatcher — the publish gate must agree on both sides.
  // Gate-closed behaviour is covered by the Slice 5 tests below.
  // A test may substitute its own gate (P1-R24 recheck test).
  const { store: realTombstones, dir } = makeTestTombstones();
  const cleanupStore = makeTestDashboardCleanup(dir);
  const tombstones = opts.tombstones ?? realTombstones;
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
    outbox,
    tombstones,
    cleanupStore,
  });
  const lostCalls: { jobId?: number; reason: string }[] = [];
  const dispatcher = new DashboardDispatcher({
    lifecycle,
    outbox,
    audit,
    lock,
    clock: { now: () => NOW },
    logger: testLogger,
    tombstones,
    onOwnershipLost: (detail) => {
      lostCalls.push(detail);
    },
  });
  // P1-R10 readiness: the dispatcher only publishes after login.
  // The harness marks it ready unless the test opts out (not-ready
  // test below).
  if (opts.ready !== false) dispatcher.markReady();
  const owner = { id: FIXTURES.ownerId, tier: 'owner' as const };
  if (opts.channelConfigured !== false) {
    settings.set('dashboard_channel_id', CHANNEL_ID, owner);
  }
  schedule.createSlot({ weekday: 1, localTime: '19:00', title: 'Test Stream' }, owner);
  schedule.materialize();
  return {
    db,
    audit,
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
    tombstones,
    cleanupStore,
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
    // P1-R14: the lifecycle's final epoch check (at the end of the
    // cycle) fires before the conditional completion — the loss is
    // still terminal and the job is never marked delivered. The
    // zero-row conditional-completion signal remains as the backstop
    // for a loss in the smaller window after that check, and is
    // unit-tested in outbox-repository.test.ts.
    expect(lostCalls).toEqual([{ jobId: job!.id, reason: 'dispatch-lock-lost' }]);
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

describe('dashboard dispatcher — Issue #9 corrective (P1-R10, P1-R11, P1-R14)', () => {
  it('stale+pending restart coalesces: the stale job is superseded, the pending job delivers', async () => {
    const { dispatcher, outbox, lock, gateway } = buildHarness();
    const jobA = outbox.getPendingDashboardEdit();
    expect(jobA).toBeDefined();
    // Job A claimed by a process that died before completing it.
    expect(outbox.claimDashboardEdit(jobA!.id, lock.instanceId, lock.ownershipEpoch!, NOW)).toBe(
      true,
    );
    // A later schedule change enqueued job B (pending).
    const jobB = outbox.enqueueDashboardEdit(GUILD_ID, 'second', NOW);
    dispatcher.start();
    // P1-R11: the stale job must NOT be requeued alongside the
    // pending one (that would violate the unique pending index) —
    // it is preserved as superseded history.
    expect(outbox.getById(jobA!.id)?.state).toBe('superseded');
    expect(outbox.getById(jobB)?.state).toBe('pending');
    await dispatcher.poll();
    expect(outbox.getById(jobB)?.state).toBe('delivered');
    expect(gateway.callsOf('send')).toHaveLength(1);
    expect(dispatcher.getJobCounts()).toEqual({ pending: 0, needsReview: 0, dead: 0 });
  });

  it('a failed claim ends the poll cycle (no infinite loop) and takes the terminal loss path', async () => {
    const { db, dispatcher, outbox, gateway, lostCalls } = buildHarness();
    const job = outbox.getPendingDashboardEdit();
    expect(job).toBeDefined();
    // Ownership moved to another process before the poll.
    db.prepare(
      "UPDATE instance_lock SET owner_instance_id = 'other-process', ownership_epoch = ownership_epoch + 1 WHERE id = 1",
    ).run();
    // The poll must RESOLVE (this test completing is the proof) —
    // the same pending row must not spin the loop forever (P1-R11).
    await dispatcher.poll();
    expect(lostCalls).toEqual([{ jobId: job!.id, reason: 'claim-epoch-mismatch' }]);
    expect(outbox.getById(job!.id)?.state).toBe('pending');
    // The dispatcher stopped: a further poll does nothing.
    await dispatcher.poll();
    expect(gateway.calls).toHaveLength(0);
  });

  it('overlapping poll and admin channel change are serialized through one boundary', async () => {
    const { dispatcher, outbox, gateway, schedule, owner, settings } = buildHarness();
    const OTHER_CHANNEL_ID = '777777777777777777';
    dispatcher.start();
    await dispatcher.poll();
    schedule.addInstance({ startUtcMs: Date.UTC(2026, 11, 10, 0, 0), title: 'Extra' }, owner);
    let concurrent = 0;
    let maxConcurrent = 0;
    const originalEdit = gateway.editMessage.bind(gateway);
    gateway.editMessage = async (channelId, messageId, body) => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await sleep(30);
      try {
        await originalEdit(channelId, messageId, body);
      } finally {
        concurrent -= 1;
      }
    };
    // P1-R10: poll and channel change run concurrently from the
    // caller's view, but the shared executor serializes them — the
    // gateway never sees two lifecycle operations at once.
    const [pollResult, changeResult] = await Promise.all([
      dispatcher.poll(),
      dispatcher.changeChannel(OTHER_CHANNEL_ID, owner),
    ]);
    expect(pollResult).toBeUndefined();
    expect(changeResult.outcome).toBe('changed');
    expect(maxConcurrent).toBe(1);
    expect(settings.get('dashboard_channel_id')).toBe(OTHER_CHANNEL_ID);
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(1);
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(0);
    expect(outbox.countByKindAndState('dashboard-edit', 'pending')).toBe(0);
  });

  it('stop() drains the in-flight operation before resolving; poll is a no-op after stop', async () => {
    const { dispatcher, gateway, schedule, owner } = buildHarness();
    dispatcher.start();
    await dispatcher.poll();
    schedule.addInstance({ startUtcMs: Date.UTC(2026, 11, 10, 0, 0), title: 'Extra' }, owner);
    const originalEdit = gateway.editMessage.bind(gateway);
    // Deterministic (Issue #12 follow-up): the old version delayed
    // the edit with a fixed 50 ms sleep and asserted stop() had not
    // resolved after two fixed sleeps (10 ms + 20 ms) — a wall-clock
    // assumption. Under full-suite load the test's sleeps can consume
    // more wall time than the edit's 50 ms, so the edit finished and
    // stop() resolved before the assertion, failing the test. The
    // edit now waits on a gate the test controls, so "stop() has not
    // resolved yet" is provable without any sleep: the gate is still
    // pending, and stop() can only resolve once the operation
    // finishes, which requires the gate.
    let resolveEditGate!: () => void;
    let editStarted!: () => void;
    const editStartedPromise = new Promise<void>((resolve) => {
      editStarted = resolve;
    });
    const editGate = new Promise<void>((resolve) => {
      resolveEditGate = resolve;
    });
    gateway.editMessage = async (channelId, messageId, body) => {
      editStarted();
      await editGate;
      await originalEdit(channelId, messageId, body);
    };
    const pollPromise = dispatcher.poll();
    await editStartedPromise; // the edit is in flight
    let stopResolved = false;
    const stopPromise = dispatcher.stop();
    void stopPromise.then(() => {
      stopResolved = true;
    });
    // Let stop's drain registration run; nothing on this path is
    // time-based, so a few microtask flushes are enough.
    await Promise.resolve();
    await Promise.resolve();
    // The edit gate is still pending — stop() must still be waiting.
    expect(stopResolved).toBe(false);
    resolveEditGate();
    await pollPromise;
    await stopPromise;
    expect(stopResolved).toBe(true);
    expect(gateway.callsOf('edit')).toHaveLength(1);
    // After stop, poll does nothing.
    schedule.addInstance({ startUtcMs: Date.UTC(2026, 11, 11, 0, 0), title: 'Later' }, owner);
    await dispatcher.poll();
    expect(gateway.callsOf('edit')).toHaveLength(1);
  });

  it('wake() after stop is a no-op with no unhandled rejection', async () => {
    const { dispatcher, gateway } = buildHarness();
    await dispatcher.stop();
    dispatcher.wake();
    await sleep(20);
    expect(gateway.calls).toHaveLength(0);
  });

  it('render diagnostics surface on the dispatcher for /status', async () => {
    const { db, dispatcher, owner } = buildHarness();
    // Repository write: the service rejects an invalid URL at write
    // time (P1-R18); this value predates strict validation, and the
    // renderer must still diagnose it leniently instead of failing.
    new SettingsRepository(db).upsert('twitch_channel_url', 'not-a-url', owner.id);
    dispatcher.start();
    await dispatcher.poll();
    expect(dispatcher.diagnostics).toEqual([{ field: 'twitchUrl', reason: 'invalid-url' }]);
  });

  it('the review gate parks a new job via the dispatcher instead of creating', async () => {
    const { dispatcher, outbox, lock, gateway } = buildHarness();
    dispatcher.start();
    await dispatcher.poll();
    // A blocking needs_review job exists (e.g. an earlier
    // delete-failed) and the stored message is gone.
    const parked = outbox.enqueueDashboardEdit(GUILD_ID, 'test', NOW);
    expect(
      outbox.parkNeedsReview(parked, NOW, lock.ownershipEpoch!, lock.instanceId, 'delete-failed'),
    ).toBe(true);
    await gateway.deleteMessage(CHANNEL_ID, '1000');
    outbox.enqueueDashboardEdit(GUILD_ID, 'second', NOW);
    await dispatcher.poll();
    // The new job is parked as 'review-gate' — no create happened.
    expect(gateway.callsOf('send')).toHaveLength(1);
    const needsReview = outbox.listNeedsReviewDashboardEdits();
    expect(needsReview).toContainEqual({ id: parked, parkedReason: 'delete-failed' });
    const second = needsReview.find((j) => j.id !== parked);
    expect(second?.parkedReason).toBe('review-gate');
    expect(dispatcher.getJobCounts().needsReview).toBe(2);
  });

  it('before markReady, poll is a no-op and admin operations fail closed as not-ready', async () => {
    const { dispatcher, outbox, gateway, owner } = buildHarness({ ready: false });
    dispatcher.start();
    await dispatcher.poll();
    expect(gateway.calls).toHaveLength(0);
    expect(outbox.countByKindAndState('dashboard-edit', 'pending')).toBe(1);
    expect(await dispatcher.reattach()).toEqual({ outcome: 'needs-review', reason: 'not-ready' });
    expect(await dispatcher.changeChannel('777777777777777777', owner)).toEqual({
      outcome: 'needs-review',
      reason: 'not-ready',
    });
    expect(gateway.calls).toHaveLength(0);
  });
});

describe('dashboard dispatcher — Issue #9 follow-up (durable recovery intent)', () => {
  it('a barrier survives restart: a fresh dispatcher with a new lock epoch still sees the gate', async () => {
    const {
      db,
      lock,
      settings,
      schedule,
      dashboardState,
      outbox,
      audit,
      tombstones,
      dispatcher,
      gateway,
      owner,
    } = buildHarness();
    dispatcher.start();
    await dispatcher.poll();
    expect(gateway.callsOf('send')).toHaveLength(1);
    // Tick-path ambiguous create: no job exists, so nothing is
    // parked — the barrier recorded before the send is the only gate.
    await gateway.deleteMessage(CHANNEL_ID, '1000');
    gateway.failNext('send', new Error('network down'));
    await dispatcher.tick();
    expect(outbox.listNeedsReviewDashboardEdits().map((job) => job.parkedReason)).toEqual([
      'create-in-progress',
    ]);
    // The failed send attempt is recorded in the call log; the
    // restart cycles below must not add another one.
    const sendsAfterFailure = gateway.callsOf('send').length;
    // Simulate a process restart: the old process is gone (its lock
    // released, as on a clean exit — a crash leaves the lock stale
    // instead, which is lock behavior already covered elsewhere), a
    // new lock epoch, a new lifecycle and dispatcher, the same
    // database and gateway.
    lock.release();
    const lock2 = new InstanceLock(db, 60, testLogger);
    expect(lock2.acquire()).toBe(true);
    const lifecycle2 = new DashboardLifecycle({
      dashboardState,
      audit,
      settings,
      schedule,
      gateway,
      lock: lock2,
      clock: { now: () => NOW },
      logger: testLogger,
      guildId: GUILD_ID,
      outbox,
      tombstones,
      cleanupStore: makeTestDashboardCleanup(dir),
    });
    const lostCalls2: { jobId?: number; reason: string }[] = [];
    const dispatcher2 = new DashboardDispatcher({
      lifecycle: lifecycle2,
      outbox,
      audit,
      lock: lock2,
      clock: { now: () => NOW },
      logger: testLogger,
      tombstones,
      onOwnershipLost: (detail) => {
        lostCalls2.push(detail);
      },
    });
    dispatcher2.markReady();
    dispatcher2.start();
    // Startup reattach must not create while the barrier stands.
    expect(await dispatcher2.reattach()).toEqual({
      outcome: 'needs-review',
      reason: 'review-gate',
    });
    expect(gateway.callsOf('send')).toHaveLength(sendsAfterFailure);
    // An admin rebuild resolves it and posts fresh.
    const rebuilt = await dispatcher2.rebuild(owner);
    expect(rebuilt.outcome).toBe('delivered');
    expect(gateway.callsOf('send')).toHaveLength(sendsAfterFailure + 1);
    expect(outbox.listNeedsReviewDashboardEdits()).toEqual([]);
    expect(lostCalls2).toEqual([]);
  });
});

describe('dashboard dispatcher — tombstone publish gate (Slice 5, P1-24/F-5)', () => {
  it('refuses the poll cycle while a purge is unfinished; the job stays pending and dispatches after', async () => {
    const { dispatcher, outbox, gateway, tombstones } = buildHarness();
    const { hash, keyVersion } = tombstones.computeHash('person', FIXTURES.memberId);
    tombstones.writeEntry({
      hash,
      kind: 'person',
      keyVersion,
      status: 'in-progress',
      steps: [],
      counts: {},
      createdAt: NOW,
      updatedAt: NOW,
    });
    outbox.enqueueDashboardEdit(GUILD_ID, 'test');
    await dispatcher.poll();
    expect(gateway.callsOf('send')).toHaveLength(0);
    expect(outbox.getPendingDashboardEdit()).toBeDefined();
    // Completing the purge re-opens the gate; the next poll dispatches.
    tombstones.updateEntry(hash, { status: 'completed', completedAt: NOW });
    await dispatcher.poll();
    expect(gateway.callsOf('send')).toHaveLength(1);
    expect(outbox.getPendingDashboardEdit()).toBeUndefined();
  });

  it('refuses the tick while the gate is closed', async () => {
    const { dispatcher, gateway, tombstones } = buildHarness();
    const { hash, keyVersion } = tombstones.computeHash('person', FIXTURES.memberId);
    tombstones.writeEntry({
      hash,
      kind: 'person',
      keyVersion,
      status: 'in-progress',
      steps: [],
      counts: {},
      createdAt: NOW,
      updatedAt: NOW,
    });
    await dispatcher.tick();
    expect(gateway.callsOf('send')).toHaveLength(0);
  });

  it('a latched-degraded store recovers on the next cycle and the pending job dispatches', async () => {
    // Latch the store degraded with a rename that silently does
    // nothing: the first write never lands, so the disk (missing
    // file, empty cache) IS the pre-save state.
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-tombstones-'));
    let failRenameOnce = true;
    const noRenameFs: TombstoneFs = {
      ...nodeTombstoneFs,
      renameSync: (oldPath, newPath) => {
        if (failRenameOnce) {
          failRenameOnce = false;
          return;
        }
        nodeRenameSync(oldPath, newPath);
      },
    };
    const store = new TombstoneStore({
      dir,
      keys: loadTombstoneKeys({
        ...process.env,
        DELETION_TOMBSTONE_KEY: 'test-only-tombstone-key-for-slice-5-tests',
      }),
      logger: testLogger,
      fs: noRenameFs,
    });
    const { hash, keyVersion } = store.computeHash('person', FIXTURES.memberId);
    expect(() =>
      store.writeEntry({
        hash,
        kind: 'person',
        keyVersion,
        status: 'in-progress',
        steps: [],
        counts: {},
        createdAt: NOW,
        updatedAt: NOW,
      }),
    ).toThrow();
    expect(store.isDegraded()).toBe(true);
    const { dispatcher, outbox, gateway } = buildHarness({ tombstones: store });
    const job = outbox.getPendingDashboardEdit();
    expect(job).toBeDefined();
    dispatcher.start();
    await dispatcher.poll();
    // ensurePublishable attempted the verified recovery inside its
    // throttled window: the latch cleared and the job dispatched
    // in the same cycle — no operator action, no restart.
    expect(store.isDegraded()).toBe(false);
    expect(store.canPublish()).toBe(true);
    expect(gateway.callsOf('send')).toHaveLength(1);
    expect(outbox.getById(job!.id)?.state).toBe('delivered');
  });

  it('runExclusive serializes a purge with dispatch: no send lands while the purge holds the executor', async () => {
    const { dispatcher, outbox, gateway } = buildHarness();
    outbox.enqueueDashboardEdit(GUILD_ID, 'test');
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const purgeTurn = dispatcher.runExclusive(async () => {
      await hold;
    });
    const pollTurn = dispatcher.poll();
    await sleep(20);
    expect(gateway.callsOf('send')).toHaveLength(0);
    release();
    await Promise.all([purgeTurn, pollTurn]);
    expect(gateway.callsOf('send')).toHaveLength(1);
  });
});

describe('dashboard dispatcher — gate recheck inside the executor (P1-R24, D-P1-54)', () => {
  it('a gate that closes between the cycle-entry check and the publish is caught by the in-executor recheck', async () => {
    let calls = 0;
    // Open at the cycle-entry check, closed at the recheck: a purge
    // that started after the cycle began cannot slip a publish
    // through the window between the two checks. The lifecycle's
    // own per-publish check is the last line of defence; this
    // recheck is the dispatcher's.
    const flappingGate = {
      canPublish: () => {
        calls += 1;
        return calls === 1;
      },
    } as unknown as TombstoneStore;
    const { dispatcher, outbox, gateway } = buildHarness({ tombstones: flappingGate });
    dispatcher.start();
    await dispatcher.poll();
    expect(calls).toBe(2);
    expect(gateway.callsOf('send')).toHaveLength(0);
    expect(gateway.callsOf('edit')).toHaveLength(0);
    const parked = outbox.listNeedsReviewDashboardEdits();
    expect(parked).toHaveLength(1);
    expect(parked[0]?.parkedReason).toBe('tombstone-gate');
  });

  it('the tick recheck refuses when the gate closes after the cycle-entry check', async () => {
    let calls = 0;
    const flappingGate = {
      canPublish: () => {
        calls += 1;
        return calls === 1;
      },
    } as unknown as TombstoneStore;
    const { dispatcher, gateway } = buildHarness({ tombstones: flappingGate });
    await dispatcher.tick();
    expect(calls).toBe(2);
    expect(gateway.callsOf('send')).toHaveLength(0);
    expect(gateway.callsOf('edit')).toHaveLength(0);
  });
});
