import type Database from 'better-sqlite3';
import { MessageFlags } from 'discord.js';
import { describe, expect, it, vi, type Mock } from 'vitest';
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
import { handleAdminCommand, type AdminCommandContext } from '../../src/modules/admin/commands.js';
import type { ChatInputCommandInteraction } from 'discord.js';
import { FakeDashboardGateway } from '../fakes/dashboard-gateway.js';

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
    outbox,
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
  dispatcher.markReady();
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
  roleIds?: string[];
  options?: FakeOptions;
}): { interaction: ChatInputCommandInteraction; reply: Mock } {
  const reply = vi.fn(async () => undefined);
  const subcommand = opts.options?.subcommand ?? null;
  const subcommandGroup = opts.options?.subcommandGroup ?? null;
  const strings = opts.options?.strings ?? {};
  const integers = opts.options?.integers ?? {};
  const inGuild = opts.guildOwnerId !== null && opts.guildOwnerId !== undefined;
  const interaction = {
    commandName: opts.commandName,
    user: { id: opts.userId },
    guild: inGuild ? { id: GUILD_ID, ownerId: opts.guildOwnerId } : null,
    member: inGuild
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
        if (subcommand === null && required) throw new Error('subcommand is required');
        return subcommand;
      },
      getSubcommandGroup: (required?: boolean) => {
        if (subcommandGroup === null && required) {
          throw new Error('subcommand group is required');
        }
        return subcommandGroup;
      },
      getString: (name: string, required?: boolean) => {
        const value = strings[name] ?? null;
        if (value === null && required) throw new Error(`string option ${name} is required`);
        return value;
      },
      getInteger: (name: string, required?: boolean) => {
        const value = integers[name] ?? null;
        if (value === null && required) throw new Error(`integer option ${name} is required`);
        return value;
      },
    },
    reply,
    isRepliable: () => true,
  } as unknown as ChatInputCommandInteraction;
  return { interaction, reply };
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
): Promise<{ reply: Mock; content: string }> {
  const { interaction, reply } = fakeInteraction(opts);
  await handleAdminCommand(interaction, harness.ctx);
  expect(reply).toHaveBeenCalledTimes(1);
  const call = reply.mock.calls[0]?.[0] as
    | { content: string; flags: number; allowedMentions: { parse: string[] } }
    | undefined;
  expect(call).toBeDefined();
  return { reply, content: call!.content };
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
    expect(expectEphemeral(unknown.reply)).toBe('Setting "no_such_key" is not registered.');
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
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'refresh' },
    });
    expect(expectEphemeral(reply)).toBe('Dashboard is already up to date.');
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
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'refresh' },
    });
    expect(expectEphemeral(reply)).toBe('Dashboard refreshed (edited in place).');
    expect(harness.gateway.callsOf('edit')).toHaveLength(1);
    const rendered = JSON.stringify(harness.gateway.messagesIn(CHANNEL_ID)[0]?.components);
    expect(rendered).toContain('Extra Stream');
  });

  it('/dashboard refresh reports not-configured when no channel is set', async () => {
    const harness = buildHarness({ channelConfigured: false });
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'refresh' },
    });
    expect(expectEphemeral(reply)).toBe(
      'No dashboard channel is configured. Set it with /config set dashboard_channel_id <channel id>.',
    );
  });

  it('/dashboard rebuild deletes the old message and posts fresh', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'dashboard',
      options: { subcommand: 'rebuild' },
    });
    expect(expectEphemeral(reply)).toBe('Dashboard rebuilt (new message posted).');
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
    expect(content).toMatch(/^Settings \(30\):\n/);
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
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'dashboard_channel_id', value: OTHER_CHANNEL_ID },
      },
    });
    expect(expectEphemeral(reply)).toBe(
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
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'dashboard_channel_id', value: OTHER_CHANNEL_ID },
      },
    });
    expect(expectEphemeral(reply)).toBe(`Dashboard moved to channel ${OTHER_CHANNEL_ID}.`);
    expect(harness.settings.get('dashboard_channel_id')).toBe(OTHER_CHANNEL_ID);
    expect(harness.gateway.messagesIn(CHANNEL_ID)).toHaveLength(0);
    expect(harness.gateway.messagesIn(OTHER_CHANNEL_ID)).toHaveLength(1);
    expect(harness.dashboardState.get(GUILD_ID)?.channel_id).toBe(OTHER_CHANNEL_ID);
    expect(harness.dashboardState.get(GUILD_ID)?.message_id).toBe('1001');
  });

  it('setting the same channel again is a no-op with no Discord calls', async () => {
    const harness = buildHarness();
    await postDashboard(harness);
    const { reply } = await invoke(harness, {
      ...MODERATOR_CALL,
      commandName: 'config',
      options: {
        subcommand: 'set',
        strings: { key: 'dashboard_channel_id', value: CHANNEL_ID },
      },
    });
    expect(expectEphemeral(reply)).toBe('Dashboard is already in that channel.');
    expect(harness.gateway.callsOf('delete')).toHaveLength(0);
    expect(harness.gateway.callsOf('send')).toHaveLength(1);
  });
});
