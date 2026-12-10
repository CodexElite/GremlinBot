import { describe, expect, it, vi } from 'vitest';
import {
  createTestDb,
  makeTestDashboardCleanup,
  makeTestTombstones,
  testLogger,
  FIXTURES,
} from '../helpers.js';
import { InstanceLock } from '../../src/core/instance-lock.js';
import { LockLostError, NotAuthorizedError } from '../../src/core/errors.js';
import { SettingsService } from '../../src/config/settings-service.js';
import { SettingsRepository } from '../../src/db/repositories/settings-repository.js';
import { AuditRepository } from '../../src/db/repositories/audit-repository.js';
import { DashboardStateRepository } from '../../src/db/repositories/dashboard-state-repository.js';
import { OutboxRepository } from '../../src/db/repositories/outbox-repository.js';
import { ScheduleInstancesRepository } from '../../src/db/repositories/schedule-instances-repository.js';
import { ScheduleSlotsRepository } from '../../src/db/repositories/schedule-slots-repository.js';
import { ScheduleService } from '../../src/modules/schedule/schedule-service.js';
import { DashboardLifecycle } from '../../src/modules/dashboard/lifecycle.js';
import { TombstoneStore } from '../../src/core/tombstones.js';
import { isDashboardMessage } from '../../src/modules/dashboard/identity.js';
import {
  FakeDashboardGateway,
  dashboardMessageShape,
  unknownMessageError,
} from '../fakes/dashboard-gateway.js';

/**
 * Dashboard lifecycle integration tests (Slice 3; plan P1-01, P1-04,
 * P1-07, P1-18, P1-21, P1-22, P1-23, P1-31, P1-32). Real database,
 * real instance lock (acquired), real schedule service, fake Discord
 * gateway — no real Discord call.
 */

const GUILD_ID = FIXTURES.guildId;
const CHANNEL_ID = FIXTURES.channelId;
const OTHER_CHANNEL_ID = '777777777777777777';
const BOT_ID = '999999999999999999';
// Monday Dec 7 2026, noon EST.
const NOW = Date.UTC(2026, 11, 7, 17, 0);

function buildHarness(opts: { channelConfigured?: boolean; twitchProjection?: boolean } = {}) {
  const db = createTestDb();
  const audit = new AuditRepository(db);
  const settings = new SettingsService(db, new SettingsRepository(db), audit, testLogger);
  const lock = new InstanceLock(db, 60, testLogger);
  expect(lock.acquire()).toBe(true);
  const gateway = new FakeDashboardGateway(BOT_ID);
  const dashboardState = new DashboardStateRepository(db);
  const outbox = new OutboxRepository(db);
  // Slice 5: one keyed tombstone store for the lifecycle.
  const { store: tombstones, dir } = makeTestTombstones();
  const cleanupStore = makeTestDashboardCleanup(dir);
  const schedule = new ScheduleService(db, {
    slots: new ScheduleSlotsRepository(db),
    instances: new ScheduleInstancesRepository(db),
    dashboardState,
    outbox,
    audit,
    settings,
    clock: { now: () => NOW },
    logger: testLogger,
    guildId: GUILD_ID,
  });
  const lifecycleDeps = {
    dashboardState,
    audit,
    settings,
    schedule,
    ...(opts.twitchProjection ? { live: () => null } : {}),
    gateway,
    lock,
    clock: { now: () => NOW },
    logger: testLogger,
    guildId: GUILD_ID,
    outbox,
    // Slice 5: a keyed tombstone store, so the publish gate is open
    // by default — gate-closed behaviour is covered by the Slice 5
    // lifecycle tests at the end of this file.
    tombstones,
    cleanupStore,
  };
  const lifecycle = new DashboardLifecycle(lifecycleDeps);
  const owner = { id: FIXTURES.ownerId, tier: 'owner' as const };
  const member = { id: FIXTURES.memberId, tier: 'member' as const };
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
    dashboardState,
    owner,
    member,
    outbox,
    tombstones,
    cleanupStore,
    createLifecycle: () =>
      new DashboardLifecycle({ ...lifecycleDeps, cleanupStore: makeTestDashboardCleanup(dir) }),
  };
}

describe('dashboard lifecycle — post / edit / hash (P1-01, P1-04, P1-07)', () => {
  it('posts on first build and persists channel, message, hash, timestamp', async () => {
    const { lifecycle, gateway, dashboardState } = buildHarness();
    const result = await lifecycle.ensureDashboard();
    expect(result).toEqual({ outcome: 'delivered', action: 'created', messageId: '1000' });
    expect(gateway.callsOf('send')).toHaveLength(1);
    const state = dashboardState.get(GUILD_ID);
    expect(state?.channel_id).toBe(CHANNEL_ID);
    expect(state?.message_id).toBe('1000');
    expect(state?.last_payload_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(state?.last_rendered_at).toBe(NOW);
    const posted = gateway.messagesIn(CHANNEL_ID)[0];
    expect(posted).toBeDefined();
    expect(isDashboardMessage(posted!, BOT_ID, CHANNEL_ID)).toBe(true);
  });

  it('a hash-equal second cycle is a no-op with no Discord edit', async () => {
    const { lifecycle, gateway } = buildHarness();
    await lifecycle.ensureDashboard();
    const result = await lifecycle.ensureDashboard();
    expect(result).toEqual({ outcome: 'delivered', action: 'no-op', messageId: '1000' });
    expect(gateway.callsOf('edit')).toHaveLength(0);
    expect(gateway.callsOf('send')).toHaveLength(1);
  });

  it('a schedule change edits the same message in place', async () => {
    const { lifecycle, gateway, schedule, owner, dashboardState } = buildHarness();
    await lifecycle.ensureDashboard();
    const beforeHash = dashboardState.get(GUILD_ID)?.last_payload_hash;
    schedule.addInstance(
      { startUtcMs: Date.UTC(2026, 11, 10, 0, 0), title: 'Extra Broadcast' },
      owner,
    );
    const result = await lifecycle.ensureDashboard();
    expect(result).toEqual({ outcome: 'delivered', action: 'edited', messageId: '1000' });
    expect(gateway.callsOf('send')).toHaveLength(1);
    expect(gateway.callsOf('edit')).toHaveLength(1);
    expect(dashboardState.get(GUILD_ID)?.message_id).toBe('1000');
    expect(dashboardState.get(GUILD_ID)?.last_payload_hash).not.toBe(beforeHash);
  });

  it('reattach reuses the stored message (P1-18) — no new post', async () => {
    const { lifecycle, gateway } = buildHarness();
    await lifecycle.ensureDashboard();
    const result = await lifecycle.reattach();
    expect(result).toEqual({ outcome: 'delivered', action: 'no-op', messageId: '1000' });
    expect(gateway.callsOf('send')).toHaveLength(1);
  });

  it('returns not-configured with no Discord call when no channel is set', async () => {
    const { lifecycle, gateway } = buildHarness({ channelConfigured: false });
    const result = await lifecycle.ensureDashboard();
    expect(result).toEqual({ outcome: 'not-configured' });
    expect(gateway.calls).toHaveLength(0);
  });
});

describe('dashboard lifecycle — recovery (P1-21, P1-22)', () => {
  it('a deleted stored message is recreated after an authoritative absence', async () => {
    const { lifecycle, gateway, dashboardState } = buildHarness();
    await lifecycle.ensureDashboard();
    await gateway.deleteMessage(CHANNEL_ID, '1000');
    const result = await lifecycle.ensureDashboard();
    expect(result.outcome).toBe('delivered');
    expect(result.action).toBe('created');
    expect(result.messageId).not.toBe('1000');
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(1);
    expect(dashboardState.get(GUILD_ID)?.message_id).toBe(result.messageId);
  });

  it('an edit that 404s is authoritative absence — the message is recreated, not duplicated', async () => {
    const { lifecycle, gateway, schedule, owner } = buildHarness();
    await lifecycle.ensureDashboard();
    schedule.addInstance(
      { startUtcMs: Date.UTC(2026, 11, 10, 0, 0), title: 'Extra Broadcast' },
      owner,
    );
    // The message vanishes between the fetch (which finds it) and the
    // edit (which then 404s) — the recovery search finds nothing and
    // a fresh message is created.
    const originalEdit = gateway.editMessage.bind(gateway);
    gateway.editMessage = async (channelId, messageId, body) => {
      await gateway.deleteMessage(channelId, messageId);
      return originalEdit(channelId, messageId, body);
    };
    const result = await lifecycle.ensureDashboard();
    expect(result.outcome).toBe('delivered');
    expect(result.action).toBe('created');
    expect(result.messageId).not.toBe('1000');
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(1);
  });

  it('crash-after-create: a found dashboard message is adopted with one reconciling edit', async () => {
    const { lifecycle, gateway, dashboardState } = buildHarness();
    gateway.seed(
      CHANNEL_ID,
      dashboardMessageShape('seed-1', CHANNEL_ID, BOT_ID, {
        title: '# Stale Title',
        timestamp: '2026-12-02T19:00:00.000Z',
      }),
    );
    const result = await lifecycle.ensureDashboard();
    expect(result).toEqual({ outcome: 'delivered', action: 'adopted', messageId: 'seed-1' });
    expect(gateway.callsOf('send')).toHaveLength(0);
    expect(gateway.callsOf('edit')).toHaveLength(1);
    expect(dashboardState.get(GUILD_ID)?.message_id).toBe('seed-1');
    const adopted = gateway.messagesIn(CHANNEL_ID)[0];
    expect(isDashboardMessage(adopted!, BOT_ID, CHANNEL_ID)).toBe(true);
  });

  it('two candidates: the newest is adopted and the job parks needs_review — nothing is deleted', async () => {
    const { lifecycle, gateway, dashboardState } = buildHarness();
    gateway.seed(
      CHANNEL_ID,
      dashboardMessageShape('seed-old', CHANNEL_ID, BOT_ID, {
        timestamp: '2026-12-01T19:00:00.000Z',
      }),
    );
    gateway.seed(
      CHANNEL_ID,
      dashboardMessageShape('seed-new', CHANNEL_ID, BOT_ID, {
        timestamp: '2026-12-03T19:00:00.000Z',
      }),
    );
    const result = await lifecycle.ensureDashboard();
    expect(result.outcome).toBe('needs-review');
    expect(result.reason).toBe('multiple-candidates');
    expect(dashboardState.get(GUILD_ID)?.message_id).toBe('seed-new');
    expect(gateway.callsOf('edit')).toHaveLength(1);
    expect(gateway.callsOf('delete')).toHaveLength(0);
    expect(gateway.callsOf('send')).toHaveLength(0);
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(2);
  });

  it('an incomplete recovery search parks needs_review and creates nothing', async () => {
    const { lifecycle, gateway } = buildHarness();
    gateway.searchIncomplete = true;
    const result = await lifecycle.ensureDashboard();
    expect(result).toEqual({ outcome: 'needs-review', reason: 'search-incomplete' });
    expect(gateway.callsOf('send')).toHaveLength(0);
  });

  it('a failed recovery search parks needs_review and creates nothing', async () => {
    const { lifecycle, gateway } = buildHarness();
    gateway.failNext('search', new Error('network down'));
    const result = await lifecycle.ensureDashboard();
    expect(result).toEqual({ outcome: 'needs-review', reason: 'search-failed' });
    expect(gateway.callsOf('send')).toHaveLength(0);
  });
});

describe('dashboard lifecycle — wrong channel (P1-32)', () => {
  it('a stored message found in another channel is edited there, identity retained, needs_review', async () => {
    const { lifecycle, gateway, settings, owner, dashboardState } = buildHarness();
    await lifecycle.ensureDashboard();
    // The setting moved (e.g. /config) without the message moving.
    settings.set('dashboard_channel_id', OTHER_CHANNEL_ID, owner);
    const result = await lifecycle.ensureDashboard();
    expect(result.outcome).toBe('needs-review');
    expect(result.reason).toBe('wrong-channel');
    // Edited in its ACTUAL channel, not the configured one.
    expect(gateway.callsOf('edit')).toHaveLength(1);
    expect(gateway.callsOf('edit')[0]?.channelId).toBe(CHANNEL_ID);
    expect(gateway.callsOf('send')).toHaveLength(1);
    // Identity retained: dashboard_state unchanged.
    const state = dashboardState.get(GUILD_ID);
    expect(state?.channel_id).toBe(CHANNEL_ID);
    expect(state?.message_id).toBe('1000');
  });
});

describe('dashboard lifecycle — ambiguous outcomes (P1-23)', () => {
  it('an ambiguous edit parks needs_review, keeps the old hash, and the next cycle succeeds', async () => {
    const { lifecycle, gateway, schedule, owner, dashboardState } = buildHarness();
    await lifecycle.ensureDashboard();
    const beforeHash = dashboardState.get(GUILD_ID)?.last_payload_hash;
    schedule.addInstance(
      { startUtcMs: Date.UTC(2026, 11, 10, 0, 0), title: 'Extra Broadcast' },
      owner,
    );
    gateway.failNext('edit', new Error('fetch failed'));
    const parked = await lifecycle.ensureDashboard();
    expect(parked).toEqual({ outcome: 'needs-review', reason: 'edit-ambiguous' });
    expect(dashboardState.get(GUILD_ID)?.last_payload_hash).toBe(beforeHash);
    const retried = await lifecycle.ensureDashboard();
    expect(retried).toEqual({ outcome: 'delivered', action: 'edited', messageId: '1000' });
  });
});

describe('dashboard lifecycle — epoch fencing (P1-19)', () => {
  it('ownership loss before any call throws LockLostError and makes no Discord call', async () => {
    const { lifecycle, gateway, db, lock } = buildHarness();
    await lifecycle.ensureDashboard();
    const callsBefore = gateway.calls.length;
    db.prepare(
      "UPDATE instance_lock SET owner_instance_id = 'other-process', ownership_epoch = ownership_epoch + 1 WHERE id = 1",
    ).run();
    await expect(lifecycle.ensureDashboard()).rejects.toBeInstanceOf(LockLostError);
    expect(lock.isLost).toBe(true);
    expect(gateway.calls.length).toBe(callsBefore);
  });
});

describe('dashboard lifecycle — channel change (P1-22)', () => {
  it('confirmed deletion then create in the new channel; setting and state move', async () => {
    const { lifecycle, gateway, settings, owner, dashboardState } = buildHarness();
    await lifecycle.ensureDashboard();
    const result = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(result.outcome).toBe('changed');
    expect(result.messageId).not.toBe('1000');
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(0);
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(1);
    expect(settings.get('dashboard_channel_id')).toBe(OTHER_CHANNEL_ID);
    const state = dashboardState.get(GUILD_ID);
    expect(state?.channel_id).toBe(OTHER_CHANNEL_ID);
    expect(state?.message_id).toBe(result.messageId);
  });

  it('a failed deletion fails closed: no create, setting unchanged, old dashboard active', async () => {
    const { lifecycle, gateway, settings, owner, dashboardState } = buildHarness();
    await lifecycle.ensureDashboard();
    gateway.failNext('delete', new Error('network down'));
    const result = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(result).toEqual({ outcome: 'needs-review', reason: 'delete-failed' });
    expect(settings.get('dashboard_channel_id')).toBe(CHANNEL_ID);
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(1);
    expect(gateway.callsOf('send')).toHaveLength(1);
    expect(dashboardState.get(GUILD_ID)?.message_id).toBe('1000');
  });

  it('an already-deleted old message is authoritative absence — the change proceeds', async () => {
    const { lifecycle, gateway, settings, owner } = buildHarness();
    await lifecycle.ensureDashboard();
    await gateway.deleteMessage(CHANNEL_ID, '1000');
    const result = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(result.outcome).toBe('changed');
    expect(settings.get('dashboard_channel_id')).toBe(OTHER_CHANNEL_ID);
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(1);
  });

  it('the same channel with a stored message is a no-op', async () => {
    const { lifecycle, owner } = buildHarness();
    await lifecycle.ensureDashboard();
    const result = await lifecycle.changeChannel(CHANNEL_ID, owner);
    expect(result).toEqual({ outcome: 'no-op', messageId: '1000' });
  });

  it('a member cannot change the channel', async () => {
    const { lifecycle, member } = buildHarness();
    await expect(lifecycle.changeChannel(OTHER_CHANNEL_ID, member)).rejects.toBeInstanceOf(
      NotAuthorizedError,
    );
  });
});

describe('dashboard lifecycle — rebuild (P1-32)', () => {
  const staleMessageId = '666666666666666666';

  it('posts and persists a replacement before deleting old dashboard messages', async () => {
    const { lifecycle, gateway, owner, dashboardState } = buildHarness();
    await lifecycle.ensureDashboard();
    gateway.seed(
      CHANNEL_ID,
      dashboardMessageShape(staleMessageId, CHANNEL_ID, BOT_ID, {
        timestamp: '2026-12-01T19:00:00.000Z',
      }),
    );
    // A non-dashboard message in the same channel must survive.
    gateway.seed(CHANNEL_ID, {
      id: 'human-1',
      channel_id: CHANNEL_ID,
      author: { id: '555555555555555555' },
      timestamp: '2026-12-01T18:00:00.000Z',
      components: [{ type: 10, content: 'hello' }],
    });
    const result = await lifecycle.rebuild(owner);
    expect(result.outcome).toBe('delivered');
    expect(result.action).toBe('created');
    expect(result.messageId).not.toBe('1000');
    expect(result.messageId).not.toBe(staleMessageId);
    const sendIndices = gateway.calls
      .map((call, index) => ({ call, index }))
      .filter(({ call }) => call.op === 'send' && call.channelId === CHANNEL_ID)
      .map(({ index }) => index);
    const replacementSendIndex = sendIndices.at(-1);
    const firstDeleteIndex = gateway.calls.findIndex(
      (call) => call.op === 'delete' && call.channelId === CHANNEL_ID,
    );
    expect(replacementSendIndex).toBeGreaterThanOrEqual(0);
    expect(firstDeleteIndex).toBeGreaterThan(replacementSendIndex!);
    const remaining = gateway.messagesIn(CHANNEL_ID);
    expect(remaining.map((m) => m.id)).toEqual(['human-1', result.messageId]);
    expect(dashboardState.get(GUILD_ID)?.message_id).toBe(result.messageId);
  });

  it('a cleanup failure parks needs_review while the confirmed replacement stays active', async () => {
    const { lifecycle, gateway, owner, dashboardState, cleanupStore } = buildHarness();
    await lifecycle.ensureDashboard();
    gateway.seed(
      CHANNEL_ID,
      dashboardMessageShape(staleMessageId, CHANNEL_ID, BOT_ID, {
        timestamp: '2026-12-01T19:00:00.000Z',
      }),
    );
    gateway.failNext('delete', new Error('network down'));
    const result = await lifecycle.rebuild(owner);
    expect(result).toEqual({ outcome: 'needs-review', reason: 'delete-failed' });
    // The replacement is already active; failed cleanup leaves old
    // copies visible but never removes the only working dashboard.
    expect(gateway.callsOf('send')).toHaveLength(2);
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(3);
    expect(dashboardState.get(GUILD_ID)?.message_id).toBe('1001');
    expect(
      cleanupStore.list(GUILD_ID).map(({ channelId, messageId }) => ({ channelId, messageId })),
    ).toEqual([
      { channelId: CHANNEL_ID, messageId: '1000' },
      { channelId: CHANNEL_ID, messageId: staleMessageId },
    ]);
  });

  it('a rebuild retry cleans a superseded dashboard in its previous channel', async () => {
    const { lifecycle, gateway, owner, dashboardState, createLifecycle, cleanupStore } =
      buildHarness();
    const previousMessageId = '888888888888888888';
    gateway.seed(
      OTHER_CHANNEL_ID,
      dashboardMessageShape(previousMessageId, OTHER_CHANNEL_ID, BOT_ID),
    );
    dashboardState.upsert(GUILD_ID, {
      channelId: OTHER_CHANNEL_ID,
      messageId: previousMessageId,
      lastPayloadHash: 'x'.repeat(64),
      lastRenderedAt: NOW,
    });
    gateway.failNext('delete', new Error('network down'));

    const first = await lifecycle.rebuild(owner);
    expect(first).toEqual({ outcome: 'needs-review', reason: 'delete-failed' });
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(1);

    const restartedLifecycle = createLifecycle();
    const retry = await restartedLifecycle.rebuild(owner);
    expect(retry.outcome).toBe('delivered');
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(0);
    expect(cleanupStore.list(GUILD_ID)).toEqual([]);
  });

  it('a failed replacement create preserves every existing dashboard message', async () => {
    const { lifecycle, gateway, owner, dashboardState } = buildHarness();
    await lifecycle.ensureDashboard();
    gateway.seed(
      CHANNEL_ID,
      dashboardMessageShape(staleMessageId, CHANNEL_ID, BOT_ID, {
        timestamp: '2026-12-01T19:00:00.000Z',
      }),
    );
    gateway.failNext('send', new Error('Discord create failed'));
    const result = await lifecycle.rebuild(owner);
    expect(result).toEqual({ outcome: 'needs-review', reason: 'create-failed' });
    expect(gateway.callsOf('delete')).toHaveLength(0);
    expect(gateway.messagesIn(CHANNEL_ID).map((message) => message.id)).toEqual([
      '1000',
      staleMessageId,
    ]);
    expect(dashboardState.get(GUILD_ID)?.message_id).toBe('1000');
  });

  it('a member cannot rebuild', async () => {
    const { lifecycle, member } = buildHarness();
    await expect(lifecycle.rebuild(member)).rejects.toBeInstanceOf(NotAuthorizedError);
  });
});

describe('dashboard lifecycle — Issue #9 corrective (P1-R12, P1-R13, P1-R14)', () => {
  it('an applied-but-timed-out edit is recognised by the fetched hash: next cycle is a no-op', async () => {
    const { lifecycle, gateway, schedule, owner } = buildHarness();
    await lifecycle.ensureDashboard();
    schedule.addInstance(
      { startUtcMs: Date.UTC(2026, 11, 10, 0, 0), title: 'Extra Broadcast' },
      owner,
    );
    // The edit lands server-side but the response is lost (ambiguous).
    gateway.editAppliesThenFails = true;
    const ambiguous = await lifecycle.ensureDashboard();
    expect(ambiguous).toEqual({ outcome: 'needs-review', reason: 'edit-ambiguous' });
    // The live message already carries the new payload, so the next
    // cycle compares the FETCHED hash and does NOT edit again.
    const retry = await lifecycle.ensureDashboard();
    expect(retry).toEqual({ outcome: 'delivered', action: 'no-op', messageId: '1000' });
    expect(gateway.callsOf('edit')).toHaveLength(1);
  });

  it('a genuinely failed edit retries on the next cycle (delayed acceptance)', async () => {
    const { lifecycle, gateway, schedule, owner } = buildHarness();
    await lifecycle.ensureDashboard();
    schedule.addInstance(
      { startUtcMs: Date.UTC(2026, 11, 10, 0, 0), title: 'Extra Broadcast' },
      owner,
    );
    gateway.failNext('edit', new Error('network down'));
    const ambiguous = await lifecycle.ensureDashboard();
    expect(ambiguous).toEqual({ outcome: 'needs-review', reason: 'edit-ambiguous' });
    // The live message still carries the OLD payload, so the next
    // cycle edits again — exactly one more edit, then delivered.
    const retry = await lifecycle.ensureDashboard();
    expect(retry).toEqual({ outcome: 'delivered', action: 'edited', messageId: '1000' });
    expect(gateway.callsOf('edit')).toHaveLength(2);
  });

  it('a stored ID pointing at a stranger message is never edited or deleted (identity-mismatch)', async () => {
    const { lifecycle, gateway, dashboardState } = buildHarness();
    await lifecycle.ensureDashboard();
    gateway.seed(CHANNEL_ID, {
      id: 'human-2',
      channel_id: CHANNEL_ID,
      author: { id: '555555555555555555' },
      timestamp: '2026-12-01T18:30:00.000Z',
      components: [{ type: 10, content: 'not a dashboard' }],
    });
    dashboardState.upsert(GUILD_ID, { messageId: 'human-2' });
    const result = await lifecycle.ensureDashboard();
    expect(result).toEqual({ outcome: 'needs-review', reason: 'identity-mismatch' });
    expect(gateway.callsOf('edit')).toHaveLength(0);
    expect(gateway.callsOf('delete')).toHaveLength(0);
    expect(gateway.messagesIn(CHANNEL_ID).some((m) => m.id === 'human-2')).toBe(true);
  });

  it('channel change with no stored ID searches the old channel and deletes the stray dashboard', async () => {
    const { lifecycle, gateway, settings, owner, dashboardState } = buildHarness();
    await lifecycle.ensureDashboard();
    // Crash after create but before the ID was persisted: the state
    // has no message, but the old channel still holds a dashboard.
    dashboardState.clearMessage(GUILD_ID);
    const searchesBefore = gateway.callsOf('search').length;
    const result = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(result.outcome).toBe('changed');
    expect(settings.get('dashboard_channel_id')).toBe(OTHER_CHANNEL_ID);
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(0);
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(1);
    // Two searches from the change itself: the old-channel clearance
    // search, then the new-channel recovery search before the create.
    expect(gateway.callsOf('search').length - searchesBefore).toBe(2);
  });

  it('channel change with no stored ID fails closed when the old-channel search is incomplete', async () => {
    const { lifecycle, gateway, settings, owner, dashboardState } = buildHarness();
    await lifecycle.ensureDashboard();
    dashboardState.clearMessage(GUILD_ID);
    gateway.searchIncomplete = true;
    const result = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(result).toEqual({ outcome: 'needs-review', reason: 'search-incomplete' });
    expect(settings.get('dashboard_channel_id')).toBe(CHANNEL_ID);
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(1);
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(0);
    expect(gateway.callsOf('send')).toHaveLength(1);
  });

  it('channel change with no stored ID deletes every dashboard copy in the old channel', async () => {
    const { lifecycle, gateway, settings, owner, dashboardState } = buildHarness();
    await lifecycle.ensureDashboard();
    dashboardState.clearMessage(GUILD_ID);
    gateway.seed(
      CHANNEL_ID,
      dashboardMessageShape('seed-stale', CHANNEL_ID, BOT_ID, {
        timestamp: '2026-12-01T19:00:00.000Z',
      }),
    );
    // Two dashboard copies in the old channel used to fail the move
    // closed with no in-bot resolution; each is now deleted with a
    // confirmed deletion and the move proceeds.
    const result = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(result.outcome).toBe('changed');
    expect(settings.get('dashboard_channel_id')).toBe(OTHER_CHANNEL_ID);
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(0);
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(1);
    expect(gateway.callsOf('send')).toHaveLength(2);
  });

  it('channel change refuses a destination the bot cannot send in', async () => {
    const { lifecycle, gateway, settings, owner } = buildHarness();
    await lifecycle.ensureDashboard();
    gateway.setChannelAccess(OTHER_CHANNEL_ID, {
      canView: true,
      canReadHistory: true,
      canSend: false,
    });
    const result = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(result).toEqual({ outcome: 'needs-review', reason: 'destination-unavailable' });
    expect(settings.get('dashboard_channel_id')).toBe(CHANNEL_ID);
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(1);
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(0);
    expect(gateway.callsOf('delete')).toHaveLength(0);
  });

  it('recovery without ReadMessageHistory fails closed without searching', async () => {
    const { lifecycle, gateway } = buildHarness();
    await lifecycle.ensureDashboard();
    await gateway.deleteMessage(CHANNEL_ID, '1000');
    gateway.setChannelAccess(CHANNEL_ID, {
      canView: true,
      canReadHistory: false,
      canSend: true,
    });
    const searchesBefore = gateway.callsOf('search').length;
    const result = await lifecycle.ensureDashboard();
    expect(result).toEqual({ outcome: 'needs-review', reason: 'cannot-read-history' });
    expect(gateway.callsOf('search').length - searchesBefore).toBe(0);
    expect(gateway.callsOf('send')).toHaveLength(1);
  });

  it('the review gate blocks automatic creation until an admin rebuild resolves it', async () => {
    const { lifecycle, gateway, lock, outbox, owner } = buildHarness();
    await lifecycle.ensureDashboard();
    const parked = outbox.enqueueDashboardEdit(GUILD_ID, 'test', NOW);
    expect(
      outbox.parkNeedsReview(parked, NOW, lock.ownershipEpoch!, lock.instanceId, 'delete-failed'),
    ).toBe(true);
    // Stored message gone: recovery would create — but the gate blocks it.
    await gateway.deleteMessage(CHANNEL_ID, '1000');
    const blocked = await lifecycle.ensureDashboard();
    expect(blocked).toEqual({ outcome: 'needs-review', reason: 'review-gate' });
    expect(gateway.callsOf('send')).toHaveLength(1);
    // An explicit admin rebuild delivers AND clears the stale park.
    const rebuilt = await lifecycle.rebuild(owner);
    expect(rebuilt.outcome).toBe('delivered');
    expect(rebuilt.action).toBe('created');
    expect(outbox.listNeedsReviewDashboardEdits()).toEqual([]);
    expect(outbox.getById(parked)?.state).toBe('superseded');
  });

  it('render diagnostics are surfaced on the result (invalid optional link)', async () => {
    const { db, lifecycle, owner } = buildHarness();
    // Written through the repository, not the service: the service
    // now rejects an invalid URL at write time (P1-R18), so the only
    // way a bad value can be stored is one that predates strict
    // validation. The renderer's lenient path still has to handle
    // it — that is what this test proves.
    new SettingsRepository(db).upsert('twitch_channel_url', 'not-a-url', owner.id);
    const result = await lifecycle.ensureDashboard();
    expect(result.outcome).toBe('delivered');
    expect(result.diagnostics).toEqual([{ field: 'twitchUrl', reason: 'invalid-url' }]);
  });

  it('self-healing recreation is audited', async () => {
    const { db, lifecycle, gateway } = buildHarness();
    await lifecycle.ensureDashboard();
    await gateway.deleteMessage(CHANNEL_ID, '1000');
    const result = await lifecycle.ensureDashboard();
    expect(result.outcome).toBe('delivered');
    const rows = db
      .prepare("SELECT detail FROM audit_log WHERE action = 'dashboard.self_healed'")
      .all() as { detail: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.parse(rows[0]!.detail)).toMatchObject({ action: 'stored-message-gone' });
  });
});

describe('dashboard lifecycle — Issue #9 follow-up (durable recovery intent)', () => {
  it('an ambiguous create on the no-job path leaves a durable barrier that blocks the next cycle', async () => {
    const { lifecycle, gateway, outbox } = buildHarness();
    await lifecycle.ensureDashboard();
    await gateway.deleteMessage(CHANNEL_ID, '1000');
    gateway.failNext('send', new Error('network down'));
    // Tick-like cycle: no job exists, so nothing is parked — the
    // barrier recorded before the send is the only gate.
    const failed = await lifecycle.ensureDashboard();
    expect(failed).toEqual({ outcome: 'needs-review', reason: 'create-failed' });
    expect(outbox.listNeedsReviewDashboardEdits().map((job) => job.parkedReason)).toEqual([
      'create-in-progress',
    ]);
    // The failed send attempt is recorded in the call log; the
    // blocked cycle below must not add another one.
    const sendsAfterFailure = gateway.callsOf('send').length;
    const blocked = await lifecycle.ensureDashboard();
    expect(blocked).toEqual({ outcome: 'needs-review', reason: 'review-gate' });
    expect(gateway.callsOf('send')).toHaveLength(sendsAfterFailure);
  });

  it('a create that landed but reported failure is adopted on the next cycle and clears the barrier', async () => {
    const { lifecycle, gateway, outbox } = buildHarness();
    await lifecycle.ensureDashboard();
    await gateway.deleteMessage(CHANNEL_ID, '1000');
    gateway.sendAppliesThenFails = true;
    const failed = await lifecycle.ensureDashboard();
    expect(failed).toEqual({ outcome: 'needs-review', reason: 'create-failed' });
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(1);
    expect(outbox.listNeedsReviewDashboardEdits().map((job) => job.parkedReason)).toEqual([
      'create-in-progress',
    ]);
    const adopted = await lifecycle.ensureDashboard();
    expect(adopted).toEqual({ outcome: 'delivered', action: 'adopted', messageId: '1001' });
    expect(outbox.listNeedsReviewDashboardEdits()).toEqual([]);
    expect(gateway.callsOf('send')).toHaveLength(2);
  });

  it('a verified no-op clears a stale create barrier (crash between persist and clear)', async () => {
    const { lifecycle, outbox } = buildHarness();
    await lifecycle.ensureDashboard();
    // The dashboard is healthy, but a create barrier lingers from a
    // crash after persistState and before the clear.
    outbox.recordReviewBarrier(GUILD_ID, 'create-in-progress', NOW);
    expect(outbox.listNeedsReviewDashboardEdits()).toHaveLength(1);
    const result = await lifecycle.ensureDashboard();
    expect(result).toEqual({ outcome: 'delivered', action: 'no-op', messageId: '1000' });
    expect(outbox.listNeedsReviewDashboardEdits()).toEqual([]);
  });

  it('a rebuild partial-deletion failure leaves a barrier; adopt does not clear it, admin rebuild does', async () => {
    const staleMessageId = '666666666666666666';
    const { lifecycle, gateway, outbox, owner, dashboardState } = buildHarness();
    await lifecycle.ensureDashboard();
    gateway.seed(
      CHANNEL_ID,
      dashboardMessageShape(staleMessageId, CHANNEL_ID, BOT_ID, {
        timestamp: '2026-12-01T19:00:00.000Z',
      }),
    );
    gateway.failNext('delete', new Error('network down'));
    const result = await lifecycle.rebuild(owner);
    expect(result).toEqual({ outcome: 'needs-review', reason: 'delete-failed' });
    expect(gateway.callsOf('send')).toHaveLength(2);
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(3);
    expect(dashboardState.get(GUILD_ID)?.message_id).toBe('1001');
    expect(outbox.listNeedsReviewDashboardEdits().map((job) => job.parkedReason)).toEqual([
      'rebuild-delete-in-progress',
    ]);
    // The confirmed replacement then vanishes. The next automatic
    // cycle adopts the remaining old dashboard, but the failed cleanup
    // is still unresolved — the rebuild barrier must survive the adopt.
    await gateway.deleteMessage(CHANNEL_ID, '1001');
    await gateway.deleteMessage(CHANNEL_ID, '1000');
    const adopted = await lifecycle.ensureDashboard();
    expect(adopted).toEqual({
      outcome: 'delivered',
      action: 'adopted',
      messageId: staleMessageId,
    });
    expect(outbox.listNeedsReviewDashboardEdits().map((job) => job.parkedReason)).toEqual([
      'rebuild-delete-in-progress',
    ]);
    // Only a delivered admin rebuild resolves it.
    const rebuilt = await lifecycle.rebuild(owner);
    expect(rebuilt.outcome).toBe('delivered');
    expect(outbox.listNeedsReviewDashboardEdits()).toEqual([]);
  });

  it('a failed channel-change deletion leaves a barrier that blocks automatic creates', async () => {
    const { lifecycle, gateway, settings, outbox, owner } = buildHarness();
    await lifecycle.ensureDashboard();
    gateway.failNext('delete', new Error('network down'));
    const result = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(result).toEqual({ outcome: 'needs-review', reason: 'delete-failed' });
    expect(settings.get('dashboard_channel_id')).toBe(CHANNEL_ID);
    expect(outbox.listNeedsReviewDashboardEdits().map((job) => job.parkedReason)).toEqual([
      'change-channel-delete-in-progress',
    ]);
    await gateway.deleteMessage(CHANNEL_ID, '1000');
    const blocked = await lifecycle.ensureDashboard();
    expect(blocked).toEqual({ outcome: 'needs-review', reason: 'review-gate' });
    expect(gateway.callsOf('send')).toHaveLength(1);
    // The admin retry succeeds and clears the barrier.
    const moved = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(moved.outcome).toBe('changed');
    expect(outbox.listNeedsReviewDashboardEdits()).toEqual([]);
  });
});

describe('dashboard lifecycle — Issue #9 channel-change extras cleanup', () => {
  it('channel change with a stored ID also deletes additional dashboard copies in the old channel', async () => {
    const { lifecycle, gateway, settings, owner } = buildHarness();
    await lifecycle.ensureDashboard();
    // An extra copy left by an earlier duplicate create (adopted but
    // never cleaned) sits beside the stored message.
    gateway.seed(
      CHANNEL_ID,
      dashboardMessageShape('seed-stale', CHANNEL_ID, BOT_ID, {
        timestamp: '2026-12-01T19:00:00.000Z',
      }),
    );
    // A non-dashboard message in the same channel must survive.
    gateway.seed(CHANNEL_ID, {
      id: 'human-1',
      channel_id: CHANNEL_ID,
      author: { id: '555555555555555555' },
      timestamp: '2026-12-01T18:00:00.000Z',
      components: [{ type: 10, content: 'hello' }],
    });
    const result = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(result.outcome).toBe('changed');
    expect(settings.get('dashboard_channel_id')).toBe(OTHER_CHANNEL_ID);
    expect(gateway.messagesIn(CHANNEL_ID).map((m) => m.id)).toEqual(['human-1']);
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(1);
  });

  it('a failed extras search fails closed with nothing deleted; the dashboard stays live and the retry succeeds', async () => {
    const { lifecycle, gateway, settings, owner } = buildHarness();
    await lifecycle.ensureDashboard();
    gateway.seed(
      CHANNEL_ID,
      dashboardMessageShape('seed-stale', CHANNEL_ID, BOT_ID, {
        timestamp: '2026-12-01T19:00:00.000Z',
      }),
    );
    gateway.failNext('search', new Error('network down'));
    const failed = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(failed).toEqual({ outcome: 'needs-review', reason: 'search-failed' });
    expect(settings.get('dashboard_channel_id')).toBe(CHANNEL_ID);
    // The search runs BEFORE the first deletion (D-P1-14), so a
    // known failed search costs nothing: the stored dashboard and
    // the extra are both still there, and no dashboard exists in
    // the new channel.
    expect(gateway.messagesIn(CHANNEL_ID).map((m) => m.id)).toEqual(['1000', 'seed-stale']);
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(0);
    expect(gateway.callsOf('send')).toHaveLength(1);
    expect(gateway.callsOf('delete')).toHaveLength(0);
    // An intervening recovery cycle is a plain no-op — the dashboard
    // never went down, so there is nothing to adopt.
    const recovered = await lifecycle.ensureDashboard();
    expect(recovered).toEqual({ outcome: 'delivered', action: 'no-op', messageId: '1000' });
    // Retry: the extras search now succeeds, and the move completes.
    const retried = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(retried.outcome).toBe('changed');
    expect(settings.get('dashboard_channel_id')).toBe(OTHER_CHANNEL_ID);
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(0);
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(1);
  });

  it('a failed extra deletion parks needs_review; the retry finishes the cleanup', async () => {
    const { lifecycle, gateway, settings, owner } = buildHarness();
    await lifecycle.ensureDashboard();
    // Stored message already gone (authoritative absence), so the
    // next delete call is the extras deletion.
    await gateway.deleteMessage(CHANNEL_ID, '1000');
    gateway.seed(
      CHANNEL_ID,
      dashboardMessageShape('seed-stale', CHANNEL_ID, BOT_ID, {
        timestamp: '2026-12-01T19:00:00.000Z',
      }),
    );
    gateway.failNext('delete', new Error('network down'));
    const failed = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(failed).toEqual({ outcome: 'needs-review', reason: 'delete-failed' });
    expect(settings.get('dashboard_channel_id')).toBe(CHANNEL_ID);
    expect(gateway.messagesIn(CHANNEL_ID).map((m) => m.id)).toEqual(['seed-stale']);
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(0);
    expect(gateway.callsOf('send')).toHaveLength(1);
    const retried = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(retried.outcome).toBe('changed');
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(0);
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(1);
  });

  it('an extras deletion that 404s is already gone — the move proceeds', async () => {
    const { lifecycle, gateway, settings, owner } = buildHarness();
    await lifecycle.ensureDashboard();
    // Stored message already gone (authoritative absence), so the
    // next delete call is the extras deletion — and it 404s.
    await gateway.deleteMessage(CHANNEL_ID, '1000');
    gateway.seed(
      CHANNEL_ID,
      dashboardMessageShape('seed-stale', CHANNEL_ID, BOT_ID, {
        timestamp: '2026-12-01T19:00:00.000Z',
      }),
    );
    gateway.failNext('delete', unknownMessageError());
    const deletesBefore = gateway.callsOf('delete').length;
    const result = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(result.outcome).toBe('changed');
    expect(settings.get('dashboard_channel_id')).toBe(OTHER_CHANNEL_ID);
    expect(gateway.callsOf('delete')).toHaveLength(deletesBefore + 1);
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(1);
    // Note: the fake still holds 'seed-stale' (failNext reports the
    // 10008 without removing it) — in production a 10008 means the
    // message is already gone server-side, so no assertion on the
    // old channel's contents is made here.
  });
});

describe('dashboard lifecycle — Issue #11 corrective (P1-R19 refresh gate, partial move)', () => {
  it('refresh does not bypass a create barrier to post a fresh message', async () => {
    const { lifecycle, gateway, outbox, owner } = buildHarness();
    // Ambiguous create: the send fails after the barrier is recorded.
    gateway.failNext('send', new Error('send boom'));
    const first = await lifecycle.ensureDashboard();
    expect(first).toEqual({ outcome: 'needs-review', reason: 'create-failed' });
    expect(
      outbox
        .listNeedsReviewDashboardEdits()
        .some((job) => job.parkedReason === 'create-in-progress'),
    ).toBe(true);
    // A refresh must not create while the barrier is engaged: it
    // reports needs-review and leaves the barrier in place.
    const refreshed = await lifecycle.refresh(owner);
    expect(refreshed).toEqual({ outcome: 'needs-review', reason: 'review-gate' });
    // Only the one failed send attempt — refresh made no second one.
    expect(gateway.callsOf('send')).toHaveLength(1);
    expect(
      outbox
        .listNeedsReviewDashboardEdits()
        .some((job) => job.parkedReason === 'create-in-progress'),
    ).toBe(true);
  });

  it('refresh with a verified live dashboard clears a stale create barrier', async () => {
    const { lifecycle, gateway, outbox, owner } = buildHarness();
    await lifecycle.ensureDashboard();
    // A barrier left over from an earlier ambiguous create, with the
    // dashboard since verified live: refresh proves the stored
    // message still exists (fetched-hash no-op) and clears the gate.
    outbox.recordReviewBarrier(GUILD_ID, 'create-in-progress', NOW);
    const refreshed = await lifecycle.refresh(owner);
    expect(refreshed).toEqual({ outcome: 'delivered', action: 'no-op', messageId: '1000' });
    expect(gateway.callsOf('send')).toHaveLength(1);
    expect(outbox.listNeedsReviewDashboardEdits()).toEqual([]);
  });

  it('refresh does not clear a rebuild-delete barrier', async () => {
    const { lifecycle, gateway, outbox, owner } = buildHarness();
    await lifecycle.ensureDashboard();
    outbox.recordReviewBarrier(GUILD_ID, 'rebuild-delete-in-progress', NOW);
    // The stored message was deleted out from under the bot: refresh
    // would have to create, but the destructive barrier blocks it.
    await gateway.deleteMessage(CHANNEL_ID, '1000');
    const refreshed = await lifecycle.refresh(owner);
    expect(refreshed).toEqual({ outcome: 'needs-review', reason: 'review-gate' });
    expect(
      outbox
        .listNeedsReviewDashboardEdits()
        .some((job) => job.parkedReason === 'rebuild-delete-in-progress'),
    ).toBe(true);
    // A rebuild still resolves it — the barrier blocks automatic
    // creates, not a deliberate admin rebuild.
    const rebuilt = await lifecycle.rebuild(owner);
    expect(rebuilt.outcome).toBe('delivered');
    expect(outbox.listNeedsReviewDashboardEdits()).toEqual([]);
  });

  it('a destination-create failure is a partial move with the setting moved', async () => {
    const { lifecycle, gateway, settings, outbox, owner } = buildHarness();
    await lifecycle.ensureDashboard();
    gateway.failNext('send', new Error('send boom'));
    const result = await lifecycle.changeChannel(OTHER_CHANNEL_ID, owner);
    expect(result.outcome).toBe('needs-review');
    expect(result.partialMove).toBe(true);
    expect(result.reason).toBe('create-failed');
    // The setting DID move and the old dashboard is gone — the only
    // missing piece is the new message.
    expect(settings.get('dashboard_channel_id')).toBe(OTHER_CHANNEL_ID);
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(0);
    expect(gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(0);
    expect(
      outbox
        .listNeedsReviewDashboardEdits()
        .some((job) => job.parkedReason === 'change-channel-delete-in-progress'),
    ).toBe(true);
  });
});

describe('dashboard lifecycle — tombstone publish gate (Slice 5, P1-24/F-5)', () => {
  it('refuses to publish while a purge is unfinished, with no Discord call', async () => {
    const { lifecycle, gateway, tombstones } = buildHarness();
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
    const result = await lifecycle.ensureDashboard();
    expect(result).toEqual({ outcome: 'needs-review', reason: 'tombstone-gate' });
    expect(gateway.callsOf('send')).toHaveLength(0);
    expect(gateway.callsOf('edit')).toHaveLength(0);
    // Completing the purge re-opens publishing on the next cycle.
    tombstones.updateEntry(hash, { status: 'completed', completedAt: NOW });
    const delivered = await lifecycle.ensureDashboard();
    expect(delivered.outcome).toBe('delivered');
    expect(gateway.callsOf('send')).toHaveLength(1);
  });

  it('refuses to publish when the tombstone key is missing', async () => {
    const { db, settings, schedule, gateway, lock, dashboardState, outbox, cleanupStore } =
      buildHarness();
    const noKey = new TombstoneStore({
      dir: makeTestTombstones().dir,
      keys: { current: undefined, retired: [], lostAcknowledged: false },
      logger: testLogger,
    });
    expect(noKey.canPublish()).toBe(false);
    const keyless = new DashboardLifecycle({
      dashboardState,
      audit: new AuditRepository(db),
      settings,
      schedule,
      gateway,
      lock,
      clock: { now: () => NOW },
      logger: testLogger,
      guildId: GUILD_ID,
      outbox,
      tombstones: noKey,
      cleanupStore,
    });
    const result = await keyless.ensureDashboard();
    expect(result).toEqual({ outcome: 'needs-review', reason: 'tombstone-gate' });
    expect(gateway.callsOf('send')).toHaveLength(0);
  });

  it('deleteMessageById deletes, and treats an already-gone message as deleted', async () => {
    const { lifecycle, gateway } = buildHarness();
    gateway.seed(CHANNEL_ID, dashboardMessageShape('1000', CHANNEL_ID, BOT_ID));
    expect(await lifecycle.deleteMessageById(CHANNEL_ID, '1000')).toBe(true);
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(0);
    // Unknown message (10008): already gone counts as deleted.
    expect(await lifecycle.deleteMessageById(CHANNEL_ID, '1000')).toBe(true);
  });

  it('deleteMessageById returns false on a non-10008 Discord error', async () => {
    const { lifecycle, gateway } = buildHarness();
    gateway.seed(CHANNEL_ID, dashboardMessageShape('1000', CHANNEL_ID, BOT_ID));
    gateway.failNext('delete', new Error('network down'));
    expect(await lifecycle.deleteMessageById(CHANNEL_ID, '1000')).toBe(false);
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(1);
  });
});

it.each(['edit', 'no-op', 'created'] as const)(
  'returns diagnostics from the render used for %s',
  async (action) => {
    const { lifecycle, gateway, db, owner } = buildHarness({ twitchProjection: true });
    const repository = new SettingsRepository(db);
    if (action !== 'created') await lifecycle.ensureDashboard();
    if (action === 'edit') repository.upsert('twitch_channel_url', 'invalid-link', owner.id);
    const updateSettings = () => {
      if (action !== 'edit') repository.upsert('twitch_channel_url', 'invalid-link', owner.id);
      else repository.upsert('twitch_channel_url', 'https://www.twitch.tv/fixture', owner.id);
    };
    if (action === 'created') {
      const search = gateway.searchChannel.bind(gateway);
      vi.spyOn(gateway, 'searchChannel').mockImplementationOnce(async (...args) => {
        const result = await search(...args);
        updateSettings();
        return result;
      });
    } else {
      const fetch = gateway.fetchMessage.bind(gateway);
      vi.spyOn(gateway, 'fetchMessage').mockImplementationOnce(async (...args) => {
        const message = await fetch(...args);
        updateSettings();
        return message;
      });
    }
    const result = await lifecycle.refresh(owner);
    expect(result).toMatchObject({
      outcome: 'delivered',
      action: action === 'edit' ? 'edited' : action,
    });
    if (action === 'edit') {
      expect(result.diagnostics).toBeUndefined();
      expect(gateway.callsOf('edit')).toHaveLength(1);
    } else {
      expect(result.diagnostics).toEqual([{ field: 'twitchUrl', reason: 'invalid-url' }]);
      expect(gateway.callsOf('edit')).toHaveLength(0);
    }
  },
);
