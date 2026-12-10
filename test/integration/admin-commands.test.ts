import { ManualAnnouncements } from '../../src/modules/publications/manual-announcements.js';
import { NotAuthorizedError } from '../../src/core/errors.js';
import type Database from 'better-sqlite3';
import { MessageFlags } from 'discord.js';
import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi, type Mock } from 'vitest';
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
import { handleAdminCommand, type AdminCommandContext } from '../../src/modules/admin/commands.js';
import type { ChatInputCommandInteraction } from 'discord.js';
import { FakeDashboardGateway } from '../fakes/dashboard-gateway.js';
import { PurgeService } from '../../src/modules/privacy/purge-service.js';
import { ConfirmationCodeStore } from '../../src/core/confirmation-codes.js';

/**
 * Admin command integration tests (Slice 4; plan P1-02, P1-03, P1-06
 * and Spec §1 criterion 1). Real database, real instance lock
 * (acquired), real schedule service, lifecycle and dispatcher, fake
 * Discord gateway, mocked Discord interactions — no live Discord.
 * The handlers are exercised through the real router
 * (`handleAdminCommand`), so option parsing, tier resolution, reply
 * flags and error mapping are all covered, not just the services.
 */

const GUILD_ID = FIXTURES.guildId;
const CHANNEL_ID = FIXTURES.channelId;
const OTHER_CHANNEL_ID = '777777777777777777';
const BOT_ID = '999999999999999999';
const MOD_ROLE_ID = FIXTURES.roleId;
const ADMIN_ROLE_ID = '888888888888888888';
const NOW = Date.UTC(2026, 11, 7, 17, 0);

function buildHarness(opts: { channelConfigured?: boolean } = {}) {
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
  // Slice 5: one keyed tombstone store shared by the lifecycle,
  // the dispatcher, and the purge service.
  const { store: tombstones, dir: tombstoneDir } = makeTestTombstones();
  const dashboardCleanup = makeTestDashboardCleanup(tombstoneDir);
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
    cleanupStore: dashboardCleanup,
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
  dispatcher.markReady();
  // Slice 5: the purge service, serialized through the dispatcher
  // (the same wiring as src/index.ts, with the lifecycle delete for
  // the guild purge's live message).
  const purge = new PurgeService({
    db,
    audit,
    settings: new SettingsRepository(db),
    instances,
    outbox,
    dashboardState,
    dashboardCleanup,
    tombstones,
    slots: new ScheduleSlotsRepository(db),
    codes: new ConfirmationCodeStore({ dir: tombstoneDir }),
    logger: testLogger,
    clock: { now: () => NOW },
    backupDir: tombstoneDir,
    guildId: GUILD_ID,
    runExclusive: (fn) => dispatcher.runExclusive(fn),
    isGuildPurgeEnabled: () => settings.get('guild_purge_enabled') === 'true',
    deleteDashboardMessage: (channelId, messageId) =>
      lifecycle.deleteMessageById(channelId, messageId),
  });
  const owner = { id: FIXTURES.ownerId, tier: 'owner' as const };
  if (opts.channelConfigured !== false) {
    settings.set('dashboard_channel_id', CHANNEL_ID, owner);
  }
  settings.set('moderator_role_id', MOD_ROLE_ID, owner);
  settings.set('admin_role_id', ADMIN_ROLE_ID, owner);
  schedule.createSlot({ weekday: 1, localTime: '19:00', title: 'Test Stream' }, owner);
  schedule.materialize();
  const ctx: AdminCommandContext = {
    schedule,
    settings,
    dispatcher,
    outbox,
    audit,
    logger: testLogger,
    clock: { now: () => NOW },
    guildId: GUILD_ID,
    purge,
    announcements: new ManualAnnouncements({
      db,
      settings,
      audit,
      tombstones,
      guildId: GUILD_ID,
      clock: { now: () => NOW },
      verifyOwnership: () => lock.verifyOwnership(),
      runExclusive: (fn) => dispatcher.runExclusive(fn),
    }),
  };
  return {
    db,
    audit,
    settings,
    lock,
    gateway,
    schedule,
    dispatcher,
    outbox,
    dashboardState,
    instances,
    owner,
    lostCalls,
    ctx,
    purge,
    tombstones,
    tombstoneDir,
  };
}

type Harness = ReturnType<typeof buildHarness>;

interface FakeOptions {
  subcommand?: string;
  subcommandGroup?: string | null;
  strings?: Record<string, string>;
  integers?: Record<string, number>;
}

/** A mocked Discord chat-input interaction; reply calls are recorded. */
function fakeInteraction(opts: {
  commandName: string;
  userId: string;
  guildOwnerId?: string | null;
  guildId?: string | null;
  roleIds?: string[];
  options?: FakeOptions;
  /** Every option getter throws — a malformed interaction (P1-R17). */
  brokenOptions?: boolean;
  /** The interaction carries no member object (Issue #11 follow-up). */
  memberNull?: boolean;
}): {
  interaction: ChatInputCommandInteraction;
  reply: Mock;
  deferReply: Mock;
  editReply: Mock;
} {
  const reply = vi.fn(async () => undefined);
  const deferReply = vi.fn(async () => undefined);
  const editReply = vi.fn(async () => undefined);
  const subcommand = opts.options?.subcommand ?? null;
  const subcommandGroup = opts.options?.subcommandGroup ?? null;
  const strings = opts.options?.strings ?? {};
  const integers = opts.options?.integers ?? {};
  const inGuild = opts.guildOwnerId !== null && opts.guildOwnerId !== undefined;
  // An explicit guildId overrides the derived one, so tests can put
  // an owner-tier caller in a foreign guild (P1-R17).
  const guildId = opts.guildId !== undefined ? opts.guildId : inGuild ? GUILD_ID : null;
  const throwBroken = (): never => {
    throw new Error('malformed interaction options');
  };
  const interaction = {
    commandName: opts.commandName,
    id: '999999999999999998',
    user: { id: opts.userId },
    guildId,
    guild: guildId !== null ? { id: guildId, ownerId: opts.guildOwnerId ?? null } : null,
    member:
      opts.memberNull === true
        ? null
        : guildId !== null
          ? {
              roles: {
                cache: new Map(
                  (opts.roleIds ?? []).map((id) => [id, { id }] as [string, { id: string }]),
                ),
              },
            }
          : null,
    options: {
      getSubcommand: (required?: boolean) => {
        if (opts.brokenOptions === true) throwBroken();
        if (subcommand === null && required) throw new Error('subcommand is required');
        return subcommand;
      },
      getSubcommandGroup: (required?: boolean) => {
        if (opts.brokenOptions === true) throwBroken();
        if (subcommandGroup === null && required) {
          throw new Error('subcommand group is required');
        }
        return subcommandGroup;
      },
      getString: (name: string, required?: boolean) => {
        if (opts.brokenOptions === true) throwBroken();
        const value = strings[name] ?? null;
        if (value === null && required) throw new Error(`string option ${name} is required`);
        return value;
      },
      getInteger: (name: string, required?: boolean) => {
        if (opts.brokenOptions === true) throwBroken();
        const value = integers[name] ?? null;
        if (value === null && required) throw new Error(`integer option ${name} is required`);
        return value;
      },
    },
    reply,
    deferReply,
    editReply,
    isRepliable: () => true,
  } as unknown as ChatInputCommandInteraction;
  return { interaction, reply, deferReply, editReply };
}

const OWNER_CALL = { userId: FIXTURES.ownerId, guildOwnerId: FIXTURES.ownerId };
const MODERATOR_CALL = {
  userId: FIXTURES.moderatorId,
  guildOwnerId: FIXTURES.ownerId,
  roleIds: [MOD_ROLE_ID],
};
const ADMIN_ROLE_CALL = {
  userId: FIXTURES.memberId,
  guildOwnerId: FIXTURES.ownerId,
  roleIds: [ADMIN_ROLE_ID],
};
const MEMBER_CALL = { userId: FIXTURES.memberId, guildOwnerId: FIXTURES.ownerId };
const DM_CALL = { userId: FIXTURES.memberId, guildOwnerId: null };

/** Invoke a command through the real router; return the reply args. */
async function invoke(
  harness: Harness,
  opts: Parameters<typeof fakeInteraction>[0],
): Promise<{ reply: Mock; deferReply: Mock; editReply: Mock; content: string }> {
  const { interaction, reply, deferReply, editReply } = fakeInteraction(opts);
  await handleAdminCommand(interaction, harness.ctx);
  // A read-only command never defers; a failure before defer is a reply.
  expect(deferReply).not.toHaveBeenCalled();
  expect(editReply).not.toHaveBeenCalled();
  expect(reply).toHaveBeenCalledTimes(1);
  const call = reply.mock.calls[0]?.[0] as
    | { content: string; flags: number; allowedMentions: { parse: string[] } }
    | undefined;
  expect(call).toBeDefined();
  return { reply, deferReply, editReply, content: call!.content };
}

/**
 * Run one slow command (dashboard refresh/rebuild, dashboard channel
 * move) and assert the deferral contract: exactly one ephemeral defer,
 * exactly one edit, no direct reply (P1-R15).
 */
async function invokeDeferred(
  harness: Harness,
  opts: Parameters<typeof fakeInteraction>[0],
): Promise<{ reply: Mock; deferReply: Mock; editReply: Mock; content: string }> {
  const { interaction, reply, deferReply, editReply } = fakeInteraction(opts);
  await handleAdminCommand(interaction, harness.ctx);
  expect(deferReply).toHaveBeenCalledTimes(1);
  const deferCall = deferReply.mock.calls[0]?.[0] as { flags?: number } | undefined;
  expect(deferCall?.flags).toBe(MessageFlags.Ephemeral);
  expect(editReply).toHaveBeenCalledTimes(1);
  expect(reply).not.toHaveBeenCalled();
  const editCall = editReply.mock.calls[0]?.[0] as { content?: string } | undefined;
  const content = editCall?.content ?? '';
  return { reply, deferReply, editReply, content };
}

/** Assert the reply was ephemeral with no mentions parsed; return its text. */
function expectEphemeral(reply: Mock): string {
  const call = reply.mock.calls[0]?.[0] as
    | { content: string; flags: number; allowedMentions: { parse: string[] } }
    | undefined;
  expect(call).toBeDefined();
  expect(call!.flags).toBe(MessageFlags.Ephemeral);
  expect(call!.allowedMentions).toEqual({ parse: [] });
  return call!.content;
}

function denialRows(db: Database.Database): { actor_id: string; detail: string }[] {
  return db
    .prepare("SELECT actor_id, detail FROM audit_log WHERE action = 'commands.denied'")
    .all() as { actor_id: string; detail: string }[];
}

/** Deliver the dashboard once, so later tests start from a posted state. */
async function postDashboard(harness: Harness): Promise<void> {
  harness.dispatcher.start();
  await harness.dispatcher.poll();
  expect(harness.gateway.callsOf('send')).toHaveLength(1);
  expect(harness.dashboardState.get(GUILD_ID)?.message_id).toBe('1000');
}

describe('admin commands — tier denial (P1-02)', () => {
  it('a member cannot run /schedule template add; the attempt is logged', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...MEMBER_CALL,
      commandName: 'schedule',
      options: {
        subcommandGroup: 'template',
        subcommand: 'add',
        integers: { weekday: 3 },
        strings: { time: '19:00', title: 'Nope' },
      },
    });
    expect(expectEphemeral(reply)).toBe('You are not authorized to use this command.');
    const rows = denialRows(harness.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor_id).toBe(FIXTURES.memberId);
    expect(JSON.parse(rows[0]?.detail ?? '{}').command).toBe('/schedule template add');
    expect(harness.schedule.listSlots()).toHaveLength(1);
  });

  it('a member cannot run /dashboard rebuild', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...MEMBER_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'rebuild' },
    });
    expect(expectEphemeral(reply)).toBe('You are not authorized to use this command.');
    expect(denialRows(harness.db)).toHaveLength(1);
    expect(harness.gateway.callsOf('delete')).toHaveLength(0);
  });

  it('a moderator cannot set an owner-only key', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'admin_role_id', value: '999999999999999999' },
      },
    });
    expect(expectEphemeral(reply)).toBe('You are not authorized to use this command.');
    expect(denialRows(harness.db)).toHaveLength(1);
    expect(harness.settings.get('admin_role_id')).toBe(ADMIN_ROLE_ID);
  });

  it('the guild owner can set an owner-only key', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...OWNER_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'admin_role_id', value: '999999999999999999' },
      },
    });
    expect(expectEphemeral(reply)).toBe('admin_role_id set to 999999999999999999.');
    expect(harness.settings.get('admin_role_id')).toBe('999999999999999999');
  });

  it('a non-guild (DM) invocation is denied', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...DM_CALL,
      commandName: 'schedule',
      options: { subcommand: 'list' },
    });
    expect(expectEphemeral(reply)).toBe('You are not authorized to use this command.');
    expect(denialRows(harness.db)).toHaveLength(1);
    expect(denialRows(harness.db)[0]?.actor_id).toBe(FIXTURES.memberId);
  });

  it('a moderator holding the moderator role can run /schedule add', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: {
        subcommand: 'add',
        strings: { date: '2026-12-09', time: '20:00', title: 'Extra Stream' },
      },
    });
    expect(expectEphemeral(reply)).toMatch(
      /^Broadcast #\d+ added: Wed, Dec 9, 20:00 — Extra Stream\./,
    );
  });

  it('a member holding the admin role is a moderator, not the owner', async () => {
    const harness = buildHarness();
    // Routine operation: allowed.
    const { reply } = await invoke(harness, {
      ...ADMIN_ROLE_CALL,
      commandName: 'schedule',
      options: { subcommand: 'list' },
    });
    expect(expectEphemeral(reply)).toMatch(/Upcoming \(7 days\):/);
    // Owner-only key: denied.
    const denied = await invoke(harness, {
      ...ADMIN_ROLE_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'admin_role_id', value: '999999999999999999' },
      },
    });
    expect(expectEphemeral(denied.reply)).toBe('You are not authorized to use this command.');
  });
});

describe('admin commands — validation and ephemeral errors (P1-06)', () => {
  it('template add rejects a weekday outside 0–6', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: {
        subcommandGroup: 'template',
        subcommand: 'add',
        integers: { weekday: 7 },
        strings: { time: '19:00', title: 'Nope' },
      },
    });
    expect(expectEphemeral(reply)).toMatch(/weekday/i);
    expect(harness.schedule.listSlots()).toHaveLength(1);
  });

  it('template add rejects a bad time', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: {
        subcommandGroup: 'template',
        subcommand: 'add',
        integers: { weekday: 3 },
        strings: { time: '25:00', title: 'Nope' },
      },
    });
    expect(expectEphemeral(reply)).toMatch(/time/i);
    expect(harness.schedule.listSlots()).toHaveLength(1);
  });

  it('schedule add rejects an impossible date and a malformed date', async () => {
    const harness = buildHarness();
    const impossible = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: {
        subcommand: 'add',
        strings: { date: '2026-02-30', time: '19:00', title: 'Nope' },
      },
    });
    expect(expectEphemeral(impossible.reply)).toBe('Date is not a real calendar date.');
    const malformed = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: {
        subcommand: 'add',
        strings: { date: 'Dec 7', time: '19:00', title: 'Nope' },
      },
    });
    expect(expectEphemeral(malformed.reply)).toBe('Date must be YYYY-MM-DD.');
  });

  it('schedule add rejects a start time in the past', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: {
        subcommand: 'add',
        strings: { date: '2026-12-07', time: '11:00', title: 'Too late' },
      },
    });
    expect(expectEphemeral(reply)).toMatch(/future/i);
  });

  it('schedule move/tentative/cancel reject unknown broadcast ids', async () => {
    const harness = buildHarness();
    for (const subcommand of ['move', 'tentative', 'cancel'] as const) {
      const options: FakeOptions =
        subcommand === 'move'
          ? {
              subcommand,
              integers: { id: 999 },
              strings: { date: '2026-12-09', time: '20:00' },
            }
          : { subcommand, integers: { id: 999 } };
      const { reply } = await invoke(harness, {
        ...MODERATOR_CALL,
        commandName: 'schedule',
        options,
      });
      expect(expectEphemeral(reply)).toMatch(/999/);
    }
  });

  it('schedule rest rejects both forms at once and neither form', async () => {
    const harness = buildHarness();
    const both = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: {
        subcommand: 'rest',
        integers: { id: 1, slot: 1 },
        strings: { date: '2026-12-07' },
      },
    });
    expect(expectEphemeral(both.reply)).toMatch(
      /either a broadcast id or a slot and a date, not both/,
    );
    const neither = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: { subcommand: 'rest' },
    });
    expect(expectEphemeral(neither.reply)).toMatch(/either a broadcast id or a slot and a date/);
  });

  it('schedule list rejects days outside 1–28', async () => {
    const harness = buildHarness();
    const zero = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: { subcommand: 'list', integers: { days: 0 } },
    });
    expect(expectEphemeral(zero.reply)).toBe('Days must be between 1 and 28.');
    const tooMany = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: { subcommand: 'list', integers: { days: 29 } },
    });
    expect(expectEphemeral(tooMany.reply)).toBe('Days must be between 1 and 28.');
  });

  it('config set rejects unregistered keys and empty values', async () => {
    const harness = buildHarness();
    const unknown = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'no_such_key', value: 'x' },
      },
    });
    expect(expectEphemeral(unknown.reply)).toBe(
      'Setting "no_such_key" is not registered and cannot be written.',
    );
    const empty = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: { subcommand: 'set', strings: { key: 'branding_name', value: '' } },
    });
    expect(expectEphemeral(empty.reply)).toBe('Setting "branding_name" must be 1–100 characters.');
  });

  it('config set validates the Twitch URL strictly', async () => {
    const harness = buildHarness();
    const cases: [string, RegExp][] = [
      ['not-a-url', /not a valid URL/i],
      ['http://twitch.tv/codexsaber', /https/i],
      ['https://evil.example/x', /twitch/i],
      [`https://twitch.tv/${'a'.repeat(495)}`, /512|too long/i],
    ];
    for (const [value, pattern] of cases) {
      const { reply } = await invoke(harness, {
        ...MODERATOR_CALL,
        commandName: 'config',
        options: {
          subcommand: 'set',
          strings: { key: 'twitch_channel_url', value },
        },
      });
      expect(expectEphemeral(reply)).toMatch(pattern);
      // The rejected value is never echoed back in the reply.
      expect(reply.mock.calls[0]?.[0].content as string).not.toContain(value);
    }
    expect(harness.settings.get('twitch_channel_url')).toBeUndefined();
    const ok = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'twitch_channel_url', value: 'https://twitch.tv/codexsaber' },
      },
    });
    expect(expectEphemeral(ok.reply)).toBe(
      'twitch_channel_url set to https://twitch.tv/codexsaber. Dashboard update queued.',
    );
  });

  it('config set validates timezone, integers, and booleans strictly', async () => {
    const harness = buildHarness();
    const badTimezone = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'timezone', value: 'Mars/Olympus' },
      },
    });
    expect(expectEphemeral(badTimezone.reply)).toMatch(/timezone/i);
    const badRetention = await invoke(harness, {
      ...OWNER_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'audit_retention_days', value: '10' },
      },
    });
    expect(expectEphemeral(badRetention.reply)).toBe(
      'Setting "audit_retention_days" must be between 30 and 365.',
    );
    const badBoolean = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'dashboard_show_support_slot', value: 'yes' },
      },
    });
    expect(expectEphemeral(badBoolean.reply)).toBe(
      'Setting "dashboard_show_support_slot" must be "true" or "false".',
    );
    const ok = await invoke(harness, {
      ...OWNER_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'audit_retention_days', value: '90' },
      },
    });
    expect(expectEphemeral(ok.reply)).toBe('audit_retention_days set to 90.');
  });

  it('config view rejects an unregistered key', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: { subcommand: 'view', strings: { key: 'no_such_key' } },
    });
    expect(expectEphemeral(reply)).toBe('Setting "no_such_key" is not registered.');
  });
});

describe('admin commands — schedule reads and mutations', () => {
  function firstInstanceId(harness: Harness): number {
    const instances = harness.schedule.listUpcoming(0, Date.UTC(2027, 0, 1));
    expect(instances.length).toBeGreaterThan(0);
    return instances[0]!.id;
  }

  it('/schedule template list shows the Monday template', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: { subcommandGroup: 'template', subcommand: 'list' },
    });
    expect(expectEphemeral(reply)).toBe('Templates (1):\n#1 · Mon 19:00 — Test Stream');
  });

  it('/schedule template disable marks the template disabled', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: { subcommandGroup: 'template', subcommand: 'disable', integers: { id: 1 } },
    });
    expect(expectEphemeral(reply)).toBe(
      'Template #1 disabled. Already-scheduled broadcasts are unchanged.',
    );
    const listed = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: { subcommandGroup: 'template', subcommand: 'list' },
    });
    expect(expectEphemeral(listed.reply)).toBe(
      'Templates (1):\n#1 · Mon 19:00 — Test Stream (disabled)',
    );
  });

  it('/schedule list shows the upcoming broadcast in guild time', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: { subcommand: 'list' },
    });
    expect(expectEphemeral(reply)).toMatch(
      /Upcoming \(7 days\):\n#\d+ · Mon, Dec 7, 19:00 — Test Stream/,
    );
  });

  it('/schedule move moves the broadcast and links it to the original', async () => {
    const harness = buildHarness();
    const id = firstInstanceId(harness);
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: {
        subcommand: 'move',
        integers: { id },
        strings: { date: '2026-12-09', time: '20:00' },
      },
    });
    expect(expectEphemeral(reply)).toMatch(
      new RegExp(`^Broadcast #${id} moved to Wed, Dec 9, 20:00 as #\\d+\\.$`),
    );
  });

  it('/schedule tentative, rest by id, and cancel report the broadcast id', async () => {
    const harness = buildHarness();
    const id = firstInstanceId(harness);
    const tentative = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: { subcommand: 'tentative', integers: { id } },
    });
    expect(expectEphemeral(tentative.reply)).toBe(`Broadcast #${id} marked tentative.`);
    const rest = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: { subcommand: 'rest', integers: { id } },
    });
    expect(expectEphemeral(rest.reply)).toBe(`Broadcast #${id} marked as a rest day.`);
    const cancelled = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: { subcommand: 'cancel', integers: { id } },
    });
    expect(expectEphemeral(cancelled.reply)).toBe(`Broadcast #${id} cancelled.`);
  });

  it('/schedule rest by slot and date sets a rest day for the occurrence', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: {
        subcommand: 'rest',
        integers: { slot: 1 },
        strings: { date: '2026-12-07' },
      },
    });
    expect(expectEphemeral(reply)).toBe('Rest day set for Mon, Dec 7, 19:00 (slot #1).');
  });

  it('/schedule add reports a DST-gap shift in the reply', async () => {
    const harness = buildHarness();
    // 2027-03-14 02:30 does not exist in America/New_York (spring
    // forward); the resolver shifts it, and the reply must say so.
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: {
        subcommand: 'add',
        strings: { date: '2027-03-14', time: '02:30', title: 'Gap Stream' },
      },
    });
    expect(expectEphemeral(reply)).toMatch(
      /Broadcast #\d+ added: Sun, Mar 14, 03:30 — Gap Stream\. 02:30 did not exist on that date \(DST gap\); scheduled for the shifted time\./,
    );
  });
});

describe('admin commands — dashboard refresh and rebuild', () => {
  it('/dashboard refresh reports no-op when the dashboard is current', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    const { content } = await invokeDeferred(harness, {
      ...MODERATOR_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'refresh' },
    });
    expect(content).toBe('Dashboard is already up to date.');
    expect(harness.gateway.callsOf('edit')).toHaveLength(0);
  });

  it('/dashboard refresh edits in place after a schedule change', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: {
        subcommand: 'add',
        strings: { date: '2026-12-09', time: '20:00', title: 'Extra Stream' },
      },
    });
    const { content } = await invokeDeferred(harness, {
      ...MODERATOR_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'refresh' },
    });
    expect(content).toBe('Dashboard refreshed (edited in place).');
    expect(harness.gateway.callsOf('edit')).toHaveLength(1);
    const rendered = JSON.stringify(harness.gateway.messagesIn(CHANNEL_ID)[0]?.components);
    expect(rendered).toContain('Extra Stream');
  });

  it('/dashboard refresh reports not-configured when no channel is set', async () => {
    const harness = buildHarness({ channelConfigured: false });
    const { content } = await invokeDeferred(harness, {
      ...MODERATOR_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'refresh' },
    });
    expect(content).toBe(
      'No dashboard channel is configured. Set it with /config set dashboard_channel_id <channel id>.',
    );
  });

  it('/dashboard rebuild deletes the old message and posts fresh', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    const { content } = await invokeDeferred(harness, {
      ...MODERATOR_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'rebuild' },
    });
    expect(content).toBe('Dashboard rebuilt (new message posted).');
    expect(harness.gateway.callsOf('delete')).toHaveLength(1);
    expect(harness.gateway.callsOf('send')).toHaveLength(2);
    expect(harness.gateway.messagesIn(CHANNEL_ID)).toHaveLength(1);
    expect(harness.dashboardState.get(GUILD_ID)?.message_id).toBe('1001');
  });
});

describe('admin commands — config view and privacy', () => {
  it('/config view lists all settings with unset shown as (not set)', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: { subcommand: 'view' },
    });
    const content = expectEphemeral(reply);
    expect(content).toMatch(/^Settings \(32\):\n/);
    expect(content).toContain('announcement_collection_enabled: (not set)');
    expect(content).toContain('late_announce_enabled: (not set)');
    expect(content).toContain(`dashboard_channel_id: ${CHANNEL_ID}`);
    expect(content).toContain('timezone: (not set)');
    expect(content).toContain('branding_name: (not set)');
  });

  it('/config view shows one setting, and hides sensitive values', async () => {
    const harness = buildHarness();
    const single = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: { subcommand: 'view', strings: { key: 'branding_name' } },
    });
    expect(expectEphemeral(single.reply)).toBe('branding_name: (not set)');
    await invoke(harness, {
      ...OWNER_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'twitch_credentials_managed', value: 'true' },
      },
    });
    const hidden = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: { subcommand: 'view', strings: { key: 'twitch_credentials_managed' } },
    });
    expect(expectEphemeral(hidden.reply)).toBe('twitch_credentials_managed: [hidden]');
  });

  it('/privacy reports the statement is not published yet, then the link', async () => {
    const harness = buildHarness();
    const unset = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'privacy',
    });
    expect(expectEphemeral(unset.reply)).toBe(
      'The privacy statement is not published yet. It will be linked here once it is live.',
    );
    await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: {
          key: 'privacy_statement_url',
          value: 'https://codexelite.github.io/gremlinbot-privacy',
        },
      },
    });
    const set = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'privacy',
    });
    expect(expectEphemeral(set.reply)).toBe(
      'Privacy statement: https://codexelite.github.io/gremlinbot-privacy',
    );
  });
});

describe('admin commands — config change renders (P1-03)', () => {
  it('/config set branding_name queues an edit and the render reflects it', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'branding_name', value: 'New Name' },
      },
    });
    expect(expectEphemeral(reply)).toBe('branding_name set to New Name. Dashboard update queued.');
    // The mutation enqueued a dashboard-edit job (P1-20). The wake
    // may already have dispatched it by the time this assertion runs,
    // so the job is identified by its payload reason, not its state.
    const job = harness.db
      .prepare(
        "SELECT payload FROM outbox_jobs WHERE kind = 'dashboard-edit' ORDER BY id DESC LIMIT 1",
      )
      .get() as { payload: string };
    expect(JSON.parse(job.payload).reason).toBe('config:branding_name');
    await harness.dispatcher.poll();
    expect(harness.gateway.callsOf('edit')).toHaveLength(1);
    const rendered = JSON.stringify(harness.gateway.messagesIn(CHANNEL_ID)[0]?.components);
    expect(rendered).toContain('New Name');
  });

  it('/config set timezone re-renders the week in the new zone', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    const before = JSON.stringify(harness.gateway.messagesIn(CHANNEL_ID)[0]?.components);
    expect(before).toContain('19:00');
    await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'timezone', value: 'Europe/London' },
      },
    });
    await harness.dispatcher.poll();
    expect(harness.gateway.callsOf('edit')).toHaveLength(1);
    const rendered = JSON.stringify(harness.gateway.messagesIn(CHANNEL_ID)[0]?.components);
    expect(rendered).toContain('00:00');
    expect(rendered).not.toContain('19:00');
  });

  it('/config set twitch_channel_url adds the Watch button on the next render', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'twitch_channel_url', value: 'https://twitch.tv/codexsaber' },
      },
    });
    await harness.dispatcher.poll();
    expect(harness.gateway.callsOf('edit')).toHaveLength(1);
    const rendered = JSON.stringify(harness.gateway.messagesIn(CHANNEL_ID)[0]?.components);
    expect(rendered).toContain('twitch.tv/codexsaber');
  });

  it('/config set of a non-render key enqueues no dashboard job', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'announcements_channel_id', value: '777777777777777777' },
      },
    });
    expect(expectEphemeral(reply)).toBe('announcements_channel_id set to 777777777777777777.');
    expect(harness.outbox.getPendingDashboardEdit()).toBeUndefined();
  });
});

describe('criterion 1 — command flows to a dashboard edit within 10 s', () => {
  it('a /schedule add flows command → job → dispatcher → dashboard edit', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    const start = Date.now();
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: {
        subcommand: 'add',
        strings: { date: '2026-12-09', time: '20:00', title: 'Extra Stream' },
      },
    });
    expect(expectEphemeral(reply)).toMatch(
      /^Broadcast #\d+ added: Wed, Dec 9, 20:00 — Extra Stream\./,
    );
    // The mutation enqueued a dashboard-edit job (P1-20); the
    // dispatcher wake fires during the mutation, so the job may
    // already be delivered by the time this assertion runs — identify
    // it by its payload reason, not its state.
    const job = harness.db
      .prepare(
        "SELECT payload FROM outbox_jobs WHERE kind = 'dashboard-edit' ORDER BY id DESC LIMIT 1",
      )
      .get() as { payload: string };
    expect(JSON.parse(job.payload).reason).toBe('instance-added');
    // Let the wake-driven dispatch (the production path) finish, then
    // drain explicitly so the outcome is deterministic either way.
    await new Promise((resolve) => setTimeout(resolve, 50));
    await harness.dispatcher.poll();
    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(10_000);
    expect(harness.dispatcher.getJobCounts()).toEqual({ pending: 0, needsReview: 0, dead: 0 });
    expect(harness.gateway.callsOf('edit')).toHaveLength(1);
    const rendered = JSON.stringify(harness.gateway.messagesIn(CHANNEL_ID)[0]?.components);
    expect(rendered).toContain('Extra Stream');
  });
});

describe('/config set dashboard_channel_id — move safeguards (D-P1-14, P1-22)', () => {
  it('a failing deletion leaves the setting unchanged and the old dashboard active', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    harness.gateway.failNext('delete', new Error('boom'));
    const { content } = await invokeDeferred(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'dashboard_channel_id', value: OTHER_CHANNEL_ID },
      },
    });
    expect(content).toBe(
      'Dashboard move needs review: delete-failed. The setting was not changed.',
    );
    expect(harness.settings.get('dashboard_channel_id')).toBe(CHANNEL_ID);
    expect(harness.dashboardState.get(GUILD_ID)?.message_id).toBe('1000');
    expect(harness.gateway.messagesIn(CHANNEL_ID)).toHaveLength(1);
    expect(harness.gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(0);
    // The durable barrier blocks automatic creates until an admin
    // operation resolves it.
    const barriers = harness.outbox.listNeedsReviewDashboardEdits();
    expect(barriers.some((job) => job.parkedReason === 'change-channel-delete-in-progress')).toBe(
      true,
    );
  });

  it('a successful move deletes the old message and posts in the new channel', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    const { content } = await invokeDeferred(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'dashboard_channel_id', value: OTHER_CHANNEL_ID },
      },
    });
    expect(content).toBe(`Dashboard moved to channel ${OTHER_CHANNEL_ID}.`);
    expect(harness.settings.get('dashboard_channel_id')).toBe(OTHER_CHANNEL_ID);
    expect(harness.gateway.messagesIn(CHANNEL_ID)).toHaveLength(0);
    expect(harness.gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(1);
    expect(harness.dashboardState.get(GUILD_ID)?.channel_id).toBe(OTHER_CHANNEL_ID);
    expect(harness.dashboardState.get(GUILD_ID)?.message_id).toBe('1001');
  });

  it('setting the same channel again is a no-op with no Discord calls', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    const { content } = await invokeDeferred(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'dashboard_channel_id', value: CHANNEL_ID },
      },
    });
    expect(content).toBe('Dashboard is already in that channel.');
    expect(harness.gateway.callsOf('delete')).toHaveLength(0);
    expect(harness.gateway.callsOf('send')).toHaveLength(1);
  });
});

describe('admin commands — interaction deferral (P1-R15)', () => {
  it('/dashboard rebuild defers before the first Discord call', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    const sendSpy = vi.spyOn(harness.gateway, 'sendMessage');
    const { deferReply, content } = await invokeDeferred(harness, {
      ...MODERATOR_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'rebuild' },
    });
    expect(content).toBe('Dashboard rebuilt (new message posted).');
    // The deferral precedes the slow work: its invocation order is
    // lower than the send's. (invocationCallOrder is global across
    // mocks, so this is a real before/after assertion, not a count.)
    expect(sendSpy.mock.invocationCallOrder).toHaveLength(1);
    expect(deferReply.mock.invocationCallOrder[0]).toBeLessThan(
      sendSpy.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it('/dashboard refresh defers before the edit', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: {
        subcommand: 'add',
        strings: { date: '2026-12-09', time: '20:00', title: 'Extra Stream' },
      },
    });
    const editSpy = vi.spyOn(harness.gateway, 'editMessage');
    const { deferReply, content } = await invokeDeferred(harness, {
      ...MODERATOR_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'refresh' },
    });
    expect(content).toBe('Dashboard refreshed (edited in place).');
    expect(editSpy.mock.invocationCallOrder).toHaveLength(1);
    expect(deferReply.mock.invocationCallOrder[0]).toBeLessThan(
      editSpy.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it('a failure after defer surfaces via exactly one editReply', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    harness.gateway.failNext('send', new Error('send boom'));
    const { reply, deferReply, editReply, content } = await invokeDeferred(harness, {
      ...MODERATOR_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'rebuild' },
    });
    expect(content).toMatch(/needs review: create-failed/);
    expect(deferReply).toHaveBeenCalledTimes(1);
    expect(editReply).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
  });

  it('a failure before defer is answered with a single reply, never a deferral', async () => {
    const harness = buildHarness();
    const { reply, deferReply, editReply } = await invoke(harness, {
      ...MEMBER_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'refresh' },
    });
    expect(expectEphemeral(reply)).toBe('You are not authorized to use this command.');
    expect(deferReply).not.toHaveBeenCalled();
    expect(editReply).not.toHaveBeenCalled();
    expect(denialRows(harness.db)).toHaveLength(1);
  });

  it('a failed defer aborts before dispatch: no mutation, no further Discord calls', async () => {
    // Issue #11 follow-up: the old fallback answered directly after
    // a failed defer, so an expired/ambiguous acknowledgement could
    // still execute a destructive operation with no valid response.
    // A failed defer now aborts — the rebuild never runs.
    const harness = buildHarness();
    await postDashboard(harness);
    const deletesBefore = harness.gateway.callsOf('delete').length;
    const sendsBefore = harness.gateway.callsOf('send').length;
    const { interaction, reply, deferReply, editReply } = fakeInteraction({
      ...MODERATOR_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'rebuild' },
    });
    deferReply.mockRejectedValueOnce(new Error('defer boom'));
    await handleAdminCommand(interaction, harness.ctx);
    expect(deferReply).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
    expect(editReply).not.toHaveBeenCalled();
    expect(harness.gateway.callsOf('delete')).toHaveLength(deletesBefore);
    expect(harness.gateway.callsOf('send')).toHaveLength(sendsBefore);
    expect(harness.dashboardState.get(GUILD_ID)?.message_id).toBe('1000');
  });

  it('a failing reply is a transport failure: exactly one attempt, no crash, no second reply', async () => {
    // Issue #11 follow-up: execution errors and response-transport
    // errors are distinct. The list itself succeeds; only the reply
    // fails, so there is exactly one attempt and no error reply
    // pretending the operation failed.
    const harness = buildHarness();
    const { interaction, reply, deferReply, editReply } = fakeInteraction({
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: { subcommand: 'list' },
    });
    reply.mockRejectedValueOnce(new Error('reply boom'));
    await handleAdminCommand(interaction, harness.ctx);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(deferReply).not.toHaveBeenCalled();
    expect(editReply).not.toHaveBeenCalled();
  });

  it('a failing editReply after a committed rebuild is logged, not re-reported', async () => {
    // Issue #11 follow-up: the rebuild commits (old message deleted,
    // new one posted) and only the editReply fails. The router must
    // not attempt a second reply and must not report the committed
    // operation as failed.
    const harness = buildHarness();
    await postDashboard(harness);
    const { interaction, reply, deferReply, editReply } = fakeInteraction({
      ...MODERATOR_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'rebuild' },
    });
    editReply.mockRejectedValueOnce(new Error('edit boom'));
    await handleAdminCommand(interaction, harness.ctx);
    expect(deferReply).toHaveBeenCalledTimes(1);
    expect(editReply).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
    expect(harness.gateway.callsOf('delete')).toHaveLength(1);
    expect(harness.gateway.callsOf('send')).toHaveLength(2);
    expect(harness.dashboardState.get(GUILD_ID)?.message_id).toBe('1001');
  });
});

describe('admin commands — reply bounds (P1-R16)', () => {
  it('/config view of one key with a 4000-char value is bounded, and the setting still stands', async () => {
    const harness = buildHarness();
    const longJson = `{"a":"${'x'.repeat(3992)}"}`;
    expect(longJson.length).toBe(4000);
    const set = await invoke(harness, {
      ...OWNER_CALL,
      commandName: 'config',
      options: { subcommand: 'set', strings: { key: 'feature_flags', value: longJson } },
    });
    expect(expectEphemeral(set.reply)).toBe('feature_flags set.');
    expect(harness.settings.get('feature_flags')).toBe(longJson);
    const { content } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: { subcommand: 'view', strings: { key: 'feature_flags' } },
    });
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content.endsWith('…')).toBe(true);
    // The bound is a display bound, not a failure: the value stands.
    expect(harness.settings.get('feature_flags')).toBe(longJson);
  });

  it('/schedule list with many long emoji titles stays in bounds with an exact omission count', async () => {
    const harness = buildHarness();
    const title = '🎉'.repeat(50);
    const category = '🔥'.repeat(50);
    for (let i = 0; i < 15; i += 1) {
      const day = 8 + (i % 3);
      const hour = 18 + (i % 5);
      await invoke(harness, {
        ...MODERATOR_CALL,
        commandName: 'schedule',
        options: {
          subcommand: 'add',
          strings: {
            date: `2026-12-${String(day).padStart(2, '0')}`,
            time: `${String(hour).padStart(2, '0')}:00`,
            title,
            category,
          },
        },
      });
    }
    const { content } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: { subcommand: 'list' },
    });
    expect(content.length).toBeLessThanOrEqual(2000);
    // Omission count is exact: kept lines + omitted = total in window.
    const match = /… and (\d+) more broadcasts not shown\./.exec(content);
    expect(match).not.toBeNull();
    const omitted = Number(match?.[1]);
    const kept = content.split('\n').length - 2; // header + indicator lines
    // The list window is the local week starting Dec 7 00:00 EST
    // (Dec 7 05:00 UTC) for 7 days, matching upcomingWindowUtcMs.
    const total = harness.schedule.listUpcoming(
      Date.UTC(2026, 11, 7, 5, 0),
      Date.UTC(2026, 11, 14, 5, 0),
    ).length;
    expect(kept + omitted).toBe(total);
    expect(total).toBeGreaterThan(kept);
    // No surrogate pair is split: no lone surrogates anywhere.
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(content),
    ).toBe(false);
  });

  it('/schedule list lands exactly on the 2000-unit limit with the header budgeted', async () => {
    // Issue #11 follow-up: the line budget is 2000 minus the header,
    // so the omission count accounts for the header and respond()
    // never cuts content. The arithmetic is exact: the header
    // `Upcoming (7 days):\n` is 19 units; the template line is 36
    // (the locale renders the date as `Mon, Dec 7`); ids 5–9 are 125
    // each (100-char title), ids 10–18 are 126 each, id 19 is tuned
    // to 136 with a 7-char category, and id 20 is 126. All 17 lines
    // would be 2092; dropping the last line leaves 16 kept + 1
    // omitted + the 35-unit indicator = 2000.
    const harness = buildHarness();
    const title = 'x'.repeat(100);
    for (let i = 0; i < 16; i += 1) {
      await invoke(harness, {
        ...MODERATOR_CALL,
        commandName: 'schedule',
        options: {
          subcommand: 'add',
          strings: {
            date: '2026-12-08',
            time: `${String(i).padStart(2, '0')}:00`,
            title,
            ...(i === 14 ? { category: 'y'.repeat(7) } : {}),
          },
        },
      });
    }
    const { content } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'schedule',
      options: { subcommand: 'list' },
    });
    expect(content.length).toBe(2000);
    const match = /… and (\d+) more broadcasts not shown\./.exec(content);
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBe(1);
    const kept = content.split('\n').length - 2; // header + indicator lines
    expect(kept).toBe(16);
    const total = harness.schedule.listUpcoming(
      Date.UTC(2026, 11, 7, 5, 0),
      Date.UTC(2026, 11, 14, 5, 0),
    ).length;
    expect(total).toBe(17);
    expect(kept + 1).toBe(total);
  });
});

describe('admin commands — guild checks and malformed options (P1-R17)', () => {
  it('an owner-tier caller in a foreign guild is denied and audited', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...OWNER_CALL,
      guildId: '999999999999999999',
      commandName: 'schedule',
      options: { subcommand: 'list' },
    });
    expect(expectEphemeral(reply)).toBe('You are not authorized to use this command.');
    const rows = denialRows(harness.db);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.detail ?? '{}')).toMatchObject({
      command: '/schedule list',
      reason: 'foreign-guild',
    });
    expect(harness.schedule.listSlots()).toHaveLength(1);
  });

  it('a guild member with a null guild owner is denied even with matching roles', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      userId: FIXTURES.moderatorId,
      guildOwnerId: null,
      guildId: GUILD_ID,
      roleIds: [MOD_ROLE_ID],
      commandName: 'schedule',
      options: { subcommand: 'list' },
    });
    expect(expectEphemeral(reply)).toBe('You are not authorized to use this command.');
    const rows = denialRows(harness.db);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.detail ?? '{}').reason).toBe('insufficient-tier');
  });

  it('an absent member is denied even when the user ID matches the guild owner', async () => {
    // Issue #11 follow-up: the interaction carries a guild whose
    // ownerId is the caller's user ID, but no member object — the
    // caller cannot prove they ARE the guild owner.
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...OWNER_CALL,
      memberNull: true,
      commandName: 'schedule',
      options: { subcommand: 'list' },
    });
    expect(expectEphemeral(reply)).toBe('You are not authorized to use this command.');
    const rows = denialRows(harness.db);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.detail ?? '{}').reason).toBe('insufficient-tier');
    expect(harness.schedule.listSlots()).toHaveLength(1);
  });

  it('malformed options do not bypass the denial audit', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...MEMBER_CALL,
      commandName: 'schedule',
      brokenOptions: true,
    });
    expect(expectEphemeral(reply)).toBe('You are not authorized to use this command.');
    const rows = denialRows(harness.db);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.detail ?? '{}').command).toBe('/schedule');
  });

  it('malformed options for an owner fail as a safe error, not a crash', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...OWNER_CALL,
      commandName: 'schedule',
      brokenOptions: true,
    });
    expect(expectEphemeral(reply)).toBe('Something went wrong. Try again.');
    expect(denialRows(harness.db)).toHaveLength(0);
  });
});

describe('admin commands — config validation in the service (P1-R18)', () => {
  it('/config set branding_color accepts hex and rejects anything else', async () => {
    const harness = buildHarness();
    const ok = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: { subcommand: 'set', strings: { key: 'branding_color', value: '#7c5cff' } },
    });
    expect(expectEphemeral(ok.reply)).toBe(
      'branding_color set to #7c5cff. Dashboard update queued.',
    );
    expect(harness.settings.get('branding_color')).toBe('#7c5cff');
    const bad = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: { subcommand: 'set', strings: { key: 'branding_color', value: 'red' } },
    });
    expect(expectEphemeral(bad.reply)).toBe(
      'Setting "branding_color" must be a hex colour (#rrggbb).',
    );
    expect(harness.settings.get('branding_color')).toBe('#7c5cff');
  });

  it('/config set of a sensitive key never echoes the value', async () => {
    const harness = buildHarness();
    const { reply } = await invoke(harness, {
      ...OWNER_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'twitch_credentials_managed', value: 'true' },
      },
    });
    expect(expectEphemeral(reply)).toBe('twitch_credentials_managed set.');
    // The harness seeds settings during setup, so find this write by
    // its key rather than counting rows: the audit entry for a
    // sensitive key must never carry the value.
    const rows = harness.db
      .prepare("SELECT detail FROM audit_log WHERE action = 'settings.write'")
      .all() as Array<{ detail: string }>;
    const mine = rows
      .map((row) => JSON.parse(row.detail) as { key?: string; value?: unknown })
      .find((detail) => detail.key === 'twitch_credentials_managed');
    expect(mine).toBeDefined();
    expect(mine).not.toHaveProperty('value');
  });

  it('a failing render enqueue rolls the setting and its audit entry back (D-P1-26)', async () => {
    const harness = buildHarness();
    const failingCtx: AdminCommandContext = {
      ...harness.ctx,
      outbox: {
        enqueueDashboardEdit: () => {
          throw new Error('enqueue boom');
        },
      } as unknown as OutboxRepository,
    };
    const { interaction, reply } = fakeInteraction({
      ...OWNER_CALL,
      commandName: 'config',
      options: { subcommand: 'set', strings: { key: 'branding_name', value: 'Atomic' } },
    });
    // The harness seeds settings during setup, so the atomicity
    // assertion is a before/after count, not an absolute zero.
    const countWrites = (): number =>
      (
        harness.db
          .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'settings.write'")
          .get() as { n: number }
      ).n;
    const before = countWrites();
    await handleAdminCommand(interaction, failingCtx);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(expectEphemeral(reply)).toBe('Something went wrong. Try again.');
    expect(harness.settings.get('branding_name')).toBeUndefined();
    expect(countWrites()).toBe(before);
    // The harness seeds dashboard-edit jobs during setup, so the
    // atomicity assertion is scoped to this key's reason: the failed
    // enqueue must not have left a job behind.
    const jobs = harness.db
      .prepare("SELECT payload FROM outbox_jobs WHERE kind = 'dashboard-edit'")
      .all() as Array<{ payload: string }>;
    expect(jobs.some((job) => JSON.parse(job.payload).reason === 'config:branding_name')).toBe(
      false,
    );
  });

  it('a successful render-key set enqueues exactly one dashboard job', async () => {
    const harness = buildHarness();
    await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: { subcommand: 'set', strings: { key: 'branding_name', value: 'New Name' } },
    });
    // The wake may already have dispatched the job, so it is
    // identified by its payload reason, not its state — same pattern
    // as the Slice 4 branding_name test above. The harness seeds
    // dashboard-edit jobs during setup, so the assertion is scoped
    // to this key's reason.
    const jobs = harness.db
      .prepare("SELECT payload FROM outbox_jobs WHERE kind = 'dashboard-edit'")
      .all() as Array<{ payload: string }>;
    const mine = jobs.filter((job) => JSON.parse(job.payload).reason === 'config:branding_name');
    expect(mine).toHaveLength(1);
  });
});

describe('/config set dashboard_channel_id — partial move (P1-R19)', () => {
  it('a destination-create failure is a partial move, and rebuild finishes it', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    harness.gateway.failNext('send', new Error('send boom'));
    const moved = await invokeDeferred(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'dashboard_channel_id', value: OTHER_CHANNEL_ID },
      },
    });
    expect(moved.content).toMatch(/partially completed/);
    expect(moved.content).toContain(OTHER_CHANNEL_ID);
    expect(moved.content).toMatch(/rebuild/);
    // The setting DID move; the old dashboard is gone; the barrier stands.
    expect(harness.settings.get('dashboard_channel_id')).toBe(OTHER_CHANNEL_ID);
    expect(harness.gateway.messagesIn(CHANNEL_ID)).toHaveLength(0);
    expect(harness.gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(0);
    const barriers = harness.outbox.listNeedsReviewDashboardEdits();
    expect(barriers.some((job) => job.parkedReason === 'change-channel-delete-in-progress')).toBe(
      true,
    );
    // A refresh cannot finish it: the barrier blocks the create.
    const refresh = await invokeDeferred(harness, {
      ...MODERATOR_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'refresh' },
    });
    expect(refresh.content).toMatch(/needs review: review-gate/);
    expect(
      harness.outbox
        .listNeedsReviewDashboardEdits()
        .some((job) => job.parkedReason === 'change-channel-delete-in-progress'),
    ).toBe(true);
    // A rebuild finishes it.
    const rebuilt = await invokeDeferred(harness, {
      ...MODERATOR_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'rebuild' },
    });
    expect(rebuilt.content).toBe('Dashboard rebuilt (new message posted).');
    expect(harness.gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(1);
    expect(harness.outbox.listNeedsReviewDashboardEdits()).toEqual([]);
  });
});

describe('/owner purge — preview/confirm, tier, and guild gate (Slice 5, P1-11/P1-12)', () => {
  const TARGET = FIXTURES.memberId;

  function seedTarget(harness: Harness): void {
    harness.audit.record({ actorId: TARGET, action: 'schedule.add', detail: {} });
    harness.db
      .prepare(
        `INSERT INTO outbox_jobs (idempotency_key, kind, payload, state, attempts, created_at, updated_at)
         VALUES ('seed-job', 'announce', ?, 'pending', 0, ?, ?)`,
      )
      .run(JSON.stringify({ userId: TARGET }), NOW, NOW);
  }

  function confirmCode(content: string): string {
    const match = /Confirmation code: ([0-9a-f]{8})/.exec(content);
    expect(match).not.toBeNull();
    return match![1]!;
  }

  it('denies a moderator: owner-only, audited, no tombstone written', async () => {
    const harness = buildHarness();
    const denied = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'owner',
      options: {
        subcommandGroup: 'purge',
        subcommand: 'user',
        strings: { user_id: TARGET },
      },
    });
    expect(denied.content).toBe('You are not authorized to use this command.');
    expect(harness.tombstones.listEntries()).toHaveLength(0);
    const denials = harness.db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'commands.denied'")
      .get() as { n: number };
    expect(denials.n).toBe(1);
  });

  it('previews, then deletes on confirmation with the matching code', async () => {
    const harness = buildHarness();
    seedTarget(harness);
    const preview = await invokeDeferred(harness, {
      ...OWNER_CALL,
      commandName: 'owner',
      options: {
        subcommandGroup: 'purge',
        subcommand: 'user',
        strings: { user_id: TARGET },
      },
    });
    expect(preview.content).toMatch(/Deletion preview/);
    expect(preview.content).toMatch(/Confirmation code: [0-9a-f]{8}/);
    expect(preview.content).not.toContain(TARGET);
    const code = confirmCode(preview.content);

    // A wrong code refuses and deletes nothing.
    const wrong = await invokeDeferred(harness, {
      ...OWNER_CALL,
      commandName: 'owner',
      options: {
        subcommandGroup: 'purge',
        subcommand: 'user',
        strings: { user_id: TARGET, confirm: 'deadbeef' },
      },
    });
    expect(wrong.content).toMatch(/Confirmation does not match/);
    expect(Object.values(harness.purge.verifyPerson(TARGET)).some((n) => n > 0)).toBe(true);

    const done = await invokeDeferred(harness, {
      ...OWNER_CALL,
      commandName: 'owner',
      options: {
        subcommandGroup: 'purge',
        subcommand: 'user',
        strings: { user_id: TARGET, confirm: code },
      },
    });
    expect(done.content).toMatch(/Deletion complete and verified/);
    expect(done.content).toMatch(/Tombstone: [0-9a-f]{64}/);
    expect(done.content).not.toContain(TARGET);
    expect(Object.values(harness.purge.verifyPerson(TARGET)).every((n) => n === 0)).toBe(true);
  });

  it('states the backup age-out as a PREDICTION, never as verified expiry (P1-R23 follow-up, D-P1-57)', async () => {
    const harness = buildHarness();
    seedTarget(harness);
    // A fresh local backup exists, so the reply can state a date.
    const backup = join(harness.tombstoneDir, 'saber-lounge-2026-12-07.db');
    writeFileSync(backup, 'x');
    const at = new Date(NOW - 60 * 60 * 1000);
    utimesSync(backup, at, at);
    const preview = await invokeDeferred(harness, {
      ...OWNER_CALL,
      commandName: 'owner',
      options: {
        subcommandGroup: 'purge',
        subcommand: 'user',
        strings: { user_id: TARGET },
      },
    });
    const code = confirmCode(preview.content);
    const done = await invokeDeferred(harness, {
      ...OWNER_CALL,
      commandName: 'owner',
      options: {
        subcommandGroup: 'purge',
        subcommand: 'user',
        strings: { user_id: TARGET, confirm: code },
      },
    });
    expect(done.content).toMatch(/predicted to age out on 20\d\d-\d\d-\d\d/);
    expect(done.content).toMatch(/That is a prediction, not a verification/);
  });

  it('says plainly when no stored data names the person', async () => {
    const harness = buildHarness();
    const preview = await invokeDeferred(harness, {
      ...OWNER_CALL,
      commandName: 'owner',
      options: {
        subcommandGroup: 'purge',
        subcommand: 'user',
        strings: { user_id: TARGET },
      },
    });
    expect(preview.content).toMatch(/No stored data names this person/);
  });

  it('refuses a malformed user ID', async () => {
    const harness = buildHarness();
    const preview = await invokeDeferred(harness, {
      ...OWNER_CALL,
      commandName: 'owner',
      options: {
        subcommandGroup: 'purge',
        subcommand: 'user',
        strings: { user_id: 'not-an-id' },
      },
    });
    expect(preview.content).toMatch(/A user ID must be 16–20 digits/);
  });

  it('guild purge refuses while disabled, then previews and deletes once enabled', async () => {
    const harness = buildHarness();
    const disabled = await invokeDeferred(harness, {
      ...OWNER_CALL,
      commandName: 'owner',
      options: { subcommandGroup: 'purge', subcommand: 'guild' },
    });
    expect(disabled.content).toMatch(/Guild purge is disabled/);

    harness.settings.set('guild_purge_enabled', 'true', harness.owner);
    const preview = await invokeDeferred(harness, {
      ...OWNER_CALL,
      commandName: 'owner',
      options: { subcommandGroup: 'purge', subcommand: 'guild' },
    });
    expect(preview.content).toMatch(/GUILD PURGE preview/);
    expect(preview.content).toMatch(/There is no undo/);
    const code = confirmCode(preview.content);
    const done = await invokeDeferred(harness, {
      ...OWNER_CALL,
      commandName: 'owner',
      options: { subcommandGroup: 'purge', subcommand: 'guild', strings: { confirm: code } },
    });
    expect(done.content).toMatch(/Deletion complete and verified/);
    expect(done.content).toMatch(/must be set up again/);
    // Every guild table is empty except the audit log's single
    // completion entry.
    const remaining = harness.purge.countGuildRows();
    expect(remaining['audit_log']).toBe(1);
    for (const [table, count] of Object.entries(remaining)) {
      if (table !== 'audit_log') expect(count).toBe(0);
    }
  });

  it('/privacy links the configured statement URL once set', async () => {
    const harness = buildHarness();
    harness.settings.set(
      'privacy_statement_url',
      'https://codexelite.github.io/gremlinbot-privacy/',
      harness.owner,
    );
    const reply = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'privacy',
    });
    expect(reply.content).toBe(
      'Privacy statement: https://codexelite.github.io/gremlinbot-privacy/',
    );
  });
});

it.each(['owner', 'moderator'] as const)(
  'queues one manual intent for an acknowledged %s replay',
  async (tier) => {
    const h = buildHarness();
    h.settings.set('announcements_channel_id', CHANNEL_ID, h.owner);
    h.settings.set('announcement_collection_enabled', 'true', h.owner);
    const call = fakeInteraction({
      ...OWNER_CALL,
      commandName: 'announce',
      ...(tier === 'moderator' ? { userId: FIXTURES.memberId, roleIds: [MOD_ROLE_ID] } : {}),
      options: { strings: { message: 'fixture-only message' } },
    });
    await handleAdminCommand(call.interaction, h.ctx);
    h.settings.set('announcements_channel_id', OTHER_CHANNEL_ID, h.owner);
    await handleAdminCommand(call.interaction, h.ctx);
    expect(call.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(call.editReply).toHaveBeenLastCalledWith({
      content: 'Announcement already queued.',
      allowedMentions: { parse: [] },
    });
    expect(
      h.db.prepare("SELECT count(*) FROM outbox_jobs WHERE kind = 'announce'").pluck().get(),
    ).toBe(1);
    expect(h.db.prepare('SELECT channel_id, stream_id FROM publications').get()).toEqual({
      channel_id: CHANNEL_ID,
      stream_id: null,
    });
    expect(
      JSON.stringify(
        h.db
          .prepare("SELECT detail FROM audit_log WHERE action = 'announcement.manual.queued'")
          .all(),
      ),
    ).not.toContain('fixture-only message');
  },
);

it.each(['member', 'foreign', 'failed acknowledgment'] as const)(
  'creates no manual intent after %s',
  async (scenario) => {
    const h = buildHarness();
    h.settings.set('announcements_channel_id', CHANNEL_ID, h.owner);
    const call = fakeInteraction({
      ...OWNER_CALL,
      commandName: 'announce',
      brokenOptions: scenario !== 'failed acknowledgment',
      ...(scenario === 'member' ? { userId: FIXTURES.memberId } : {}),
      ...(scenario === 'foreign' ? { guildId: OTHER_CHANNEL_ID } : {}),
      options: { strings: { message: 'must never be persisted' } },
    });
    if (scenario === 'failed acknowledgment')
      call.deferReply.mockRejectedValueOnce(new Error('fixture expired'));
    await handleAdminCommand(call.interaction, h.ctx);
    expect(
      h.db.prepare("SELECT count(*) FROM outbox_jobs WHERE kind = 'announce'").pluck().get(),
    ).toBe(0);
    if (scenario !== 'failed acknowledgment') {
      expect(call.deferReply).not.toHaveBeenCalled();
      expect(call.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: 'You are not authorized to use this command.' }),
      );
    }
  },
);

it('scrubs a person identifier from queued manual text using the existing purge', async () => {
  const h = buildHarness();
  h.settings.set('announcements_channel_id', CHANNEL_ID, h.owner);
  h.settings.set('announcement_collection_enabled', 'true', h.owner);
  const target = FIXTURES.memberId;
  const call = fakeInteraction({
    ...OWNER_CALL,
    commandName: 'announce',
    options: { strings: { message: 'Fixture note mentioning ' + target } },
  });
  await handleAdminCommand(call.interaction, h.ctx);
  const preview = h.purge.previewPerson(target);
  const result = await h.purge.executePerson(target, preview.confirmCode, h.owner.id);
  expect(result.completed).toBe(true);
  const job = h.db.prepare("SELECT state, payload FROM outbox_jobs WHERE kind = 'announce'").get();
  expect(job).toMatchObject({ state: 'pending' });
  expect(JSON.stringify(job)).not.toContain(target);
});

it.each(['unset', 'false'] as const)(
  'collects no manual announcement while the collection gate is %s',
  async (gate) => {
    const h = buildHarness();
    h.settings.set('announcements_channel_id', CHANNEL_ID, h.owner);
    if (gate === 'false') h.settings.set('announcement_collection_enabled', 'false', h.owner);
    const call = fakeInteraction({
      ...OWNER_CALL,
      commandName: 'announce',
      options: { strings: { message: 'must not be collected before live integration' } },
    });
    await handleAdminCommand(call.interaction, h.ctx);
    expect(call.editReply).toHaveBeenLastCalledWith({
      content:
        'Announcement collection is not enabled. Live integration must be authorized before announcements can be queued.',
      allowedMentions: { parse: [] },
    });
    expect(
      h.db.prepare("SELECT count(*) FROM outbox_jobs WHERE kind = 'announce'").pluck().get(),
    ).toBe(0);
    expect(h.db.prepare('SELECT count(*) FROM publications').pluck().get()).toBe(0);
    expect(
      h.db
        .prepare("SELECT count(*) FROM audit_log WHERE action = 'announcement.manual.queued'")
        .pluck()
        .get(),
    ).toBe(0);
  },
);

it('still deduplicates a replay after the collection gate closes', async () => {
  const h = buildHarness();
  h.settings.set('announcements_channel_id', CHANNEL_ID, h.owner);
  h.settings.set('announcement_collection_enabled', 'true', h.owner);
  const call = fakeInteraction({
    ...OWNER_CALL,
    commandName: 'announce',
    options: { strings: { message: 'queued while collection was authorized' } },
  });
  await handleAdminCommand(call.interaction, h.ctx);
  h.settings.set('announcement_collection_enabled', 'false', h.owner);
  await handleAdminCommand(call.interaction, h.ctx);
  expect(call.editReply).toHaveBeenLastCalledWith({
    content: 'Announcement already queued.',
    allowedMentions: { parse: [] },
  });
  expect(
    h.db.prepare("SELECT count(*) FROM outbox_jobs WHERE kind = 'announce'").pluck().get(),
  ).toBe(1);
});

it('does not let a moderator open the announcement collection gate', () => {
  const h = buildHarness();
  const moderator = { id: FIXTURES.memberId, tier: 'moderator' as const };
  expect(() => h.settings.set('announcement_collection_enabled', 'true', moderator)).toThrow(
    NotAuthorizedError,
  );
  expect(h.settings.get('announcement_collection_enabled')).toBeUndefined();
});
