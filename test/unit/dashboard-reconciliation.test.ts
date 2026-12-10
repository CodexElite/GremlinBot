import { describe, expect, it } from 'vitest';
import {
  createTestDb,
  makeTestDashboardCleanup,
  makeTestTombstones,
  testLogger,
  FIXTURES,
} from '../helpers.js';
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
import {
  buildDashboardPayload,
  hashFetchedDashboard,
  normalizeFetchedComponent,
} from '../../src/modules/dashboard/payload.js';
import { FakeDashboardGateway, toDiscordResponseShape } from '../fakes/dashboard-gateway.js';

/**
 * Dashboard reconciliation regression tests (Issue #14, P1-R25, B5 /
 * criterion 11). The live failure: during an idle period the
 * dashboard's last-updated timestamp advanced every 5 minutes and
 * Discord showed an "(edited)" marker, with no schedule/config
 * changes and no jobs. Root cause — Discord's GET-message response
 * returns every component with a Discord-assigned sequential `id`
 * (and may materialise `disabled: false` / `spoiler: false`), while
 * the outbound builder JSON carries none of those, so the fetched
 * hash never equalled the built hash and every tick PATCHed. The
 * fake gateway used to return exactly what was sent, which hid it;
 * every test in this file runs with `discordShapedResponses = true`
 * so reads return the Discord response shape.
 *
 * Real database, real instance lock (acquired), real schedule
 * service, lifecycle and dispatcher, fake Discord gateway — no real
 * Discord call. The clock is injected and mutable: time advances
 * only when the test advances it.
 */

const GUILD_ID = FIXTURES.guildId;
const CHANNEL_ID = FIXTURES.channelId;
const BOT_ID = '999999999999999999';
// Monday Dec 7 2026, noon EST.
const T0 = Date.UTC(2026, 11, 7, 17, 0);
const TICK_MS = 5 * 60 * 1000;

function buildHarness() {
  let nowMs = T0;
  const clock = { now: () => nowMs };
  const db = createTestDb();
  const audit = new AuditRepository(db);
  const settings = new SettingsService(db, new SettingsRepository(db), audit, testLogger);
  const lock = new InstanceLock(db, 60, testLogger);
  expect(lock.acquire()).toBe(true);
  const gateway = new FakeDashboardGateway(BOT_ID);
  gateway.discordShapedResponses = true;
  const dashboardState = new DashboardStateRepository(db);
  const outbox = new OutboxRepository(db);
  const { store: tombstones, dir } = makeTestTombstones();
  const cleanupStore = makeTestDashboardCleanup(dir);
  const schedule = new ScheduleService(db, {
    slots: new ScheduleSlotsRepository(db),
    instances: new ScheduleInstancesRepository(db),
    dashboardState,
    outbox,
    audit,
    settings,
    clock,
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
    clock,
    logger: testLogger,
    guildId: GUILD_ID,
    outbox,
    tombstones,
    cleanupStore,
  });
  const dispatcher = new DashboardDispatcher({
    lifecycle,
    outbox,
    audit,
    lock,
    clock,
    logger: testLogger,
    tombstones,
    onOwnershipLost: () => undefined,
  });
  dispatcher.markReady();
  const owner = { id: FIXTURES.ownerId, tier: 'owner' as const };
  settings.set('dashboard_channel_id', CHANNEL_ID, owner);
  settings.set('twitch_channel_url', 'https://twitch.tv/codexsaber', owner);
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
    dashboardState,
    owner,
    tombstones,
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

/** A built payload with links, so the action row and button are present. */
function builtPayload() {
  return buildDashboardPayload({
    brandingName: 'Saber Lounge',
    brandingColor: null,
    brandingFooterText: null,
    weeklyFocusText: null,
    timezone: 'America/New_York',
    nowUtcMs: T0,
    instances: [],
    showSupportSlot: false,
    twitchUrl: 'https://twitch.tv/codexsaber',
    vodUrl: null,
    live: null,
  });
}

describe('hashFetchedDashboard — Discord response shape (P1-R25)', () => {
  it('a Discord-shaped fetched message hashes equal to the built payload', () => {
    const built = builtPayload();
    const fetched = { components: toDiscordResponseShape(built.message.components) };
    expect(hashFetchedDashboard(fetched as never)).toBe(built.hash);
  });

  it('the fetched hash still differs when the live content genuinely differs', () => {
    const built = builtPayload();
    const other = buildDashboardPayload({
      brandingName: 'Other Lounge',
      brandingColor: null,
      brandingFooterText: null,
      weeklyFocusText: null,
      timezone: 'America/New_York',
      nowUtcMs: T0,
      instances: [],
      showSupportSlot: false,
      twitchUrl: 'https://twitch.tv/codexsaber',
      vodUrl: null,
      live: null,
    });
    const fetched = { components: toDiscordResponseShape(other.message.components) };
    expect(hashFetchedDashboard(fetched as never)).not.toBe(built.hash);
  });

  it('a disabled button still hashes different (a true value inside the hashed children is semantic)', () => {
    const built = builtPayload();
    const shaped = toDiscordResponseShape(built.message.components) as Record<string, unknown>[];
    const container = shaped[0] as Record<string, unknown>;
    const children = container['components'] as Record<string, unknown>[];
    const actionRow = children.find((child) => child['type'] === 1) as Record<string, unknown>;
    const buttons = actionRow['components'] as Record<string, unknown>[];
    const button = buttons[0] as Record<string, unknown>;
    button['disabled'] = true;
    expect(hashFetchedDashboard({ components: shaped } as never)).not.toBe(built.hash);
  });

  it('an outer container with spoiler: true hashes different from the intended payload (P1-R25 follow-up)', () => {
    const built = builtPayload();
    const shaped = toDiscordResponseShape(built.message.components) as Record<string, unknown>[];
    const container = shaped[0] as Record<string, unknown>;
    container['spoiler'] = true;
    expect(hashFetchedDashboard({ components: shaped } as never)).not.toBe(built.hash);
  });

  it('an outer container with spoiler: false hashes equal (equivalent to absent)', () => {
    const built = builtPayload();
    const shaped = toDiscordResponseShape(built.message.components) as Record<string, unknown>[];
    const container = shaped[0] as Record<string, unknown>;
    // The Discord response shape materialises spoiler: false on the
    // container; assert the precondition, then the equivalence.
    expect(container['spoiler']).toBe(false);
    expect(hashFetchedDashboard({ components: shaped } as never)).toBe(built.hash);
  });

  it('an outer container with no spoiler field hashes equal', () => {
    const built = builtPayload();
    const shaped = toDiscordResponseShape(built.message.components) as Record<string, unknown>[];
    const container = Object.fromEntries(
      Object.entries(shaped[0] as Record<string, unknown>).filter(([key]) => key !== 'spoiler'),
    );
    expect(hashFetchedDashboard({ components: [container, ...shaped.slice(1)] } as never)).toBe(
      built.hash,
    );
  });

  it('unverifiable fetched messages still return null, never a match', () => {
    expect(hashFetchedDashboard({} as never)).toBeNull();
    expect(hashFetchedDashboard({ components: [] } as never)).toBeNull();
    expect(hashFetchedDashboard({ components: [{ type: 10, content: 'x' }] } as never)).toBeNull();
    const built = builtPayload();
    const noMarker = { components: toDiscordResponseShape(built.message.components) };
    const container = (noMarker.components as Record<string, unknown>[])[0] as Record<
      string,
      unknown
    >;
    const children = container['components'] as Record<string, unknown>[];
    children[children.length - 1] = { type: 10, content: 'Not the marker' };
    expect(hashFetchedDashboard(noMarker as never)).toBeNull();
  });

  it('normalizeFetchedComponent strips ids and false defaults but keeps true ones', () => {
    const normalized = normalizeFetchedComponent({
      type: 17,
      id: 1,
      spoiler: false,
      components: [
        { type: 10, id: 2, content: 'Hello' },
        {
          type: 1,
          id: 3,
          components: [
            { type: 2, id: 4, style: 5, label: 'Go', url: 'https://example.test', disabled: false },
          ],
        },
        { type: 17, id: 5, spoiler: true, components: [] },
      ],
    });
    expect(normalized).toEqual({
      type: 17,
      components: [
        { type: 10, content: 'Hello' },
        {
          type: 1,
          components: [{ type: 2, style: 5, label: 'Go', url: 'https://example.test' }],
        },
        { type: 17, spoiler: true, components: [] },
      ],
    });
  });

  it('normalizeFetchedComponent keeps semantic fields on non-component records (P1-R25 follow-up)', () => {
    // An emoji object's `id` names a custom emoji — it is semantic,
    // not a Discord-assigned component id, so the scoped rule keeps
    // it (the old indiscriminate rule would have stripped it). The
    // button's own `id` and its `disabled: false` default are still
    // dropped, because the button IS a component.
    const normalized = normalizeFetchedComponent({
      type: 2,
      id: 9,
      style: 5,
      label: 'Go',
      url: 'https://example.test',
      disabled: false,
      emoji: { name: 'saber', id: '123456789012345678', animated: false },
    });
    expect(normalized).toEqual({
      type: 2,
      style: 5,
      label: 'Go',
      url: 'https://example.test',
      emoji: { name: 'saber', id: '123456789012345678', animated: false },
    });
  });

  it('normalizeFetchedComponent does not drop id/defaults on non-component records', () => {
    const normalized = normalizeFetchedComponent({
      type: 10,
      id: 1,
      content: 'x',
      meta: { id: 'abc', disabled: false, spoiler: false },
    });
    expect(normalized).toEqual({
      type: 10,
      content: 'x',
      meta: { id: 'abc', disabled: false, spoiler: false },
    });
  });
});

describe('reconciliation — repeated idle cycles (P1-R25, B5)', () => {
  it('twelve idle ticks produce zero edits and an unchanged lastRenderedAt', async () => {
    const h = buildHarness();
    const created = await h.lifecycle.ensureDashboard();
    expect(created).toEqual({ outcome: 'delivered', action: 'created', messageId: '1000' });
    const settledAt = h.dashboardState.get(GUILD_ID)?.last_rendered_at;
    expect(settledAt).toBe(T0);
    for (let i = 0; i < 12; i++) {
      h.advance(TICK_MS);
      const result = await h.lifecycle.ensureDashboard();
      expect(result).toEqual({ outcome: 'delivered', action: 'no-op', messageId: '1000' });
    }
    expect(h.gateway.callsOf('edit')).toHaveLength(0);
    expect(h.gateway.callsOf('send')).toHaveLength(1);
    expect(h.dashboardState.get(GUILD_ID)?.last_rendered_at).toBe(settledAt);
  });

  it('dispatcher ticks over an idle hour produce zero edits', async () => {
    const h = buildHarness();
    await h.lifecycle.ensureDashboard();
    const settledAt = h.dashboardState.get(GUILD_ID)?.last_rendered_at;
    for (let i = 0; i < 12; i++) {
      h.advance(TICK_MS);
      await h.dispatcher.tick();
    }
    expect(h.gateway.callsOf('edit')).toHaveLength(0);
    expect(h.dashboardState.get(GUILD_ID)?.last_rendered_at).toBe(settledAt);
  });

  it('a branding change after idle ticks publishes exactly once, then idle is a no-op again', async () => {
    const h = buildHarness();
    await h.lifecycle.ensureDashboard();
    for (let i = 0; i < 3; i++) {
      h.advance(TICK_MS);
      await h.lifecycle.ensureDashboard();
    }
    expect(h.gateway.callsOf('edit')).toHaveLength(0);
    h.settings.set('branding_color', '#00aa88', h.owner);
    h.advance(TICK_MS);
    const changed = await h.lifecycle.ensureDashboard();
    expect(changed).toEqual({ outcome: 'delivered', action: 'edited', messageId: '1000' });
    expect(h.gateway.callsOf('edit')).toHaveLength(1);
    expect(h.dashboardState.get(GUILD_ID)?.last_rendered_at).toBe(h.now());
    h.advance(TICK_MS);
    const settled = await h.lifecycle.ensureDashboard();
    expect(settled).toEqual({ outcome: 'delivered', action: 'no-op', messageId: '1000' });
    expect(h.gateway.callsOf('edit')).toHaveLength(1);
  });

  it('a schedule change after idle ticks publishes exactly once', async () => {
    const h = buildHarness();
    await h.lifecycle.ensureDashboard();
    for (let i = 0; i < 3; i++) {
      h.advance(TICK_MS);
      await h.lifecycle.ensureDashboard();
    }
    expect(h.gateway.callsOf('edit')).toHaveLength(0);
    h.schedule.createSlot({ weekday: 3, localTime: '19:00', title: 'Wednesday Stream' }, h.owner);
    h.schedule.materialize();
    h.advance(TICK_MS);
    const changed = await h.lifecycle.ensureDashboard();
    expect(changed).toEqual({ outcome: 'delivered', action: 'edited', messageId: '1000' });
    expect(h.gateway.callsOf('edit')).toHaveLength(1);
    h.advance(TICK_MS);
    const settled = await h.lifecycle.ensureDashboard();
    expect(settled).toEqual({ outcome: 'delivered', action: 'no-op', messageId: '1000' });
    expect(h.gateway.callsOf('edit')).toHaveLength(1);
  });

  it('a genuinely different live message still edits — the compare is not always-match', async () => {
    const h = buildHarness();
    await h.lifecycle.ensureDashboard();
    h.advance(TICK_MS);
    const settled = await h.lifecycle.ensureDashboard();
    expect(settled.action).toBe('no-op');
    // The live message is replaced out-of-band with different content
    // (another operator's edit, or a stale render): same marker, other text.
    const other = buildDashboardPayload({
      brandingName: 'Other Lounge',
      brandingColor: null,
      brandingFooterText: null,
      weeklyFocusText: null,
      timezone: 'America/New_York',
      nowUtcMs: h.now(),
      instances: [],
      showSupportSlot: false,
      twitchUrl: 'https://twitch.tv/codexsaber',
      vodUrl: null,
      live: null,
    });
    h.gateway.applyEdit(CHANNEL_ID, '1000', other.message.components as unknown[]);
    h.advance(TICK_MS);
    const repaired = await h.lifecycle.ensureDashboard();
    expect(repaired).toEqual({ outcome: 'delivered', action: 'edited', messageId: '1000' });
    expect(h.gateway.callsOf('edit')).toHaveLength(1);
  });

  it('adopt of a matching Discord-shaped message records identity without advancing lastRenderedAt', async () => {
    const h = buildHarness();
    const created = await h.lifecycle.ensureDashboard();
    expect(created).toEqual({ outcome: 'delivered', action: 'created', messageId: '1000' });
    // Crash-create shape: the message exists, but the stored identity
    // was never recorded (or was lost) — the next cycle adopts it.
    h.dashboardState.clearMessage(GUILD_ID);
    h.advance(TICK_MS);
    const adopted = await h.lifecycle.ensureDashboard();
    expect(adopted).toEqual({ outcome: 'delivered', action: 'adopted', messageId: '1000' });
    expect(h.gateway.callsOf('edit')).toHaveLength(0);
    const state = h.dashboardState.get(GUILD_ID);
    expect(state?.message_id).toBe('1000');
    expect(state?.channel_id).toBe(CHANNEL_ID);
    expect(state?.last_payload_hash).toMatch(/^[0-9a-f]{64}$/);
    // No edit happened, so the edit timestamp does not advance: the
    // adopt keeps the (null) stored value instead of stamping now.
    expect(state?.last_rendered_at).toBeNull();
  });
});
