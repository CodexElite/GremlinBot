import {
  Events,
  MessageFlags,
  PermissionFlagsBits,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import {
  canUseStatus,
  createDiscordClient,
  formatStatus,
  handleStatus,
  type BotStatus,
} from '../../src/discord/client.js';
import type { Logger } from '../../src/core/logger.js';
import { FIXTURES } from '../helpers.js';

const STATUS: BotStatus = {
  instanceId: 'test-instance',
  startedAt: Date.now() - 30_000,
  discordConnected: true,
  lockOwned: true,
  lockEpoch: 1,
  lastDashboardUpdate: null,
  lastEventReceived: null,
  lastBackup: { state: 'never-run' },
  dashboardJobs: { pending: 0, needsReview: 0, dead: 0 },
  dashboardDiagnostics: [],
  // Slice 5: keyed store, no deletions recorded yet.
  tombstones: {
    keyState: 'ok',
    fileState: 'missing',
    unfinished: 0,
    unverifiable: 0,
    restorePending: false,
    degraded: false,
  },
};

function recordingLogger(): { logger: Logger; warns: unknown[][] } {
  const warns: unknown[][] = [];
  const logger = {
    warn: (...args: unknown[]) => {
      warns.push(args);
    },
    info: () => undefined,
    error: () => undefined,
    debug: () => undefined,
    fatal: () => undefined,
    trace: () => undefined,
  } as unknown as Logger;
  return { logger, warns };
}

interface FakeOptions {
  userId?: string;
  ownerId?: string;
  guild?: boolean;
  member?: boolean;
  permissions?: bigint[];
}

function fakeInteraction(options: FakeOptions = {}): {
  interaction: ChatInputCommandInteraction;
  replies: unknown[];
} {
  const replies: unknown[] = [];
  const granted = new Set(options.permissions ?? []);
  const interaction = {
    user: { id: options.userId ?? FIXTURES.memberId },
    guild: options.guild === false ? null : { ownerId: options.ownerId ?? FIXTURES.ownerId },
    member: options.member === false ? null : {},
    memberPermissions: {
      has: (flag: bigint) => granted.has(flag),
    },
    reply: vi.fn(async (replyOptions: unknown) => {
      replies.push(replyOptions);
    }),
  } as unknown as ChatInputCommandInteraction;
  return { interaction, replies };
}

describe('canUseStatus — server-side authorization', () => {
  it('allows the guild owner', () => {
    const { interaction } = fakeInteraction({ userId: FIXTURES.ownerId });
    expect(canUseStatus(interaction)).toBe(true);
  });

  it('allows Administrator', () => {
    const { interaction } = fakeInteraction({
      permissions: [PermissionFlagsBits.Administrator],
    });
    expect(canUseStatus(interaction)).toBe(true);
  });

  it('allows ManageGuild', () => {
    const { interaction } = fakeInteraction({
      permissions: [PermissionFlagsBits.ManageGuild],
    });
    expect(canUseStatus(interaction)).toBe(true);
  });

  it('denies an ordinary member', () => {
    const { interaction } = fakeInteraction({ permissions: [] });
    expect(canUseStatus(interaction)).toBe(false);
  });

  it('denies a non-guild interaction', () => {
    const { interaction } = fakeInteraction({ guild: false });
    expect(canUseStatus(interaction)).toBe(false);
  });

  it('denies when member is null', () => {
    const { interaction } = fakeInteraction({ member: false });
    expect(canUseStatus(interaction)).toBe(false);
  });
});

describe('handleStatus — denial logging and no status disclosure (P0-R12)', () => {
  it('owner receives the status, ephemeral, with no denial log', async () => {
    const { logger, warns } = recordingLogger();
    const { interaction, replies } = fakeInteraction({ userId: FIXTURES.ownerId });
    await handleStatus(interaction, () => STATUS, logger);
    expect(replies).toHaveLength(1);
    const reply = replies[0] as {
      content: string;
      flags: number;
      allowedMentions: { parse: string[] };
    };
    expect(reply.content).toContain('Saber Lounge Bot — status');
    expect(reply.flags).toBe(MessageFlags.Ephemeral);
    expect(reply.allowedMentions).toEqual({ parse: [] });
    expect(warns).toHaveLength(0);
  });

  it('Administrator and ManageGuild receive the status', async () => {
    const { logger } = recordingLogger();
    for (const permissions of [
      [PermissionFlagsBits.Administrator],
      [PermissionFlagsBits.ManageGuild],
    ]) {
      const { interaction, replies } = fakeInteraction({ permissions });
      await handleStatus(interaction, () => STATUS, logger);
      const reply = replies[0] as { content: string };
      expect(reply.content).toContain('Uptime:');
    }
  });

  it('ordinary member is denied ephemeral, logged, and sees no status', async () => {
    const { logger, warns } = recordingLogger();
    const { interaction, replies } = fakeInteraction({ permissions: [] });
    await handleStatus(interaction, () => STATUS, logger);
    expect(replies).toHaveLength(1);
    const reply = replies[0] as {
      content: string;
      flags: number;
      allowedMentions: { parse: string[] };
    };
    expect(reply.content).toBe('You are not authorized to use /status.');
    expect(reply.flags).toBe(MessageFlags.Ephemeral);
    expect(reply.allowedMentions).toEqual({ parse: [] });
    expect(reply.content).not.toContain('Uptime:');
    expect(reply.content).not.toContain('Discord:');
    expect(warns).toHaveLength(1);
    const [logged, message] = warns[0] as [Record<string, unknown>, string];
    expect(message).toContain('unauthorized /status attempt');
    expect(logged['actorId']).toBe(FIXTURES.memberId);
    expect(logged['command']).toBe('status');
    expect(typeof logged['timestamp']).toBe('string');
    // Log carries actor ID, command and timestamp only — no status content.
    expect(JSON.stringify(logged)).not.toContain('Uptime');
    expect(JSON.stringify(logged)).not.toContain('Saber Lounge Bot');
  });

  it('non-guild interaction is denied and logged', async () => {
    const { logger, warns } = recordingLogger();
    const { interaction, replies } = fakeInteraction({ guild: false });
    await handleStatus(interaction, () => STATUS, logger);
    const reply = replies[0] as { content: string; flags: number };
    expect(reply.content).toBe('You are not authorized to use /status.');
    expect(reply.flags).toBe(MessageFlags.Ephemeral);
    expect(warns).toHaveLength(1);
  });
});

describe('connection transitions — reconnect/resume restores connected state (P0-R14)', () => {
  it('ready → disconnect → resume → ready restores connected, with health callbacks each time', () => {
    const { logger } = recordingLogger();
    const transitions: string[] = [];
    let connected = false;
    const client = createDiscordClient({
      token: 'x'.repeat(59),
      clientId: FIXTURES.clientId,
      guildId: FIXTURES.guildId,
      logger,
      getStatus: () => STATUS,
      onDiscordConnected: (event) => {
        connected = true;
        transitions.push(`connected:${event}`);
      },
      onDiscordDisconnected: (event) => {
        connected = false;
        transitions.push(`disconnected:${event}`);
      },
    });

    expect(connected).toBe(false);
    client.emit(Events.ClientReady, client as never);
    expect(connected).toBe(true);
    client.emit(Events.ShardDisconnect, new CloseEvent('close'), 0);
    expect(connected).toBe(false);
    client.emit(Events.ShardResume, 0, 0);
    expect(connected).toBe(true);
    client.emit(Events.ShardReconnecting, 0);
    expect(connected).toBe(false);
    client.emit(Events.ShardReady, 0, new Set());
    expect(connected).toBe(true);
    // A second ClientReady (reconnect) still fires — `on`, not `once`.
    client.emit(Events.ClientReady, client as never);
    expect(connected).toBe(true);

    expect(transitions).toEqual([
      'connected:clientReady',
      'disconnected:shardDisconnect',
      'connected:shardResume',
      'disconnected:shardReconnecting',
      'connected:shardReady',
      'connected:clientReady',
    ]);
    client.destroy();
  });
});

describe('formatStatus — dashboard state (Slice 3, P1-17)', () => {
  it('reports the real last dashboard update and stuck-job counts', () => {
    const rendered = formatStatus({
      ...STATUS,
      lastDashboardUpdate: Date.UTC(2026, 11, 7, 17, 0),
      dashboardJobs: { pending: 1, needsReview: 2, dead: 0 },
    });
    expect(rendered).toContain('Last dashboard update: 2026-12-07T17:00:00.000Z');
    expect(rendered).toContain('Dashboard jobs: 1 pending · 2 need review · 0 dead');
  });

  it('reports no dashboard update yet and no stuck jobs', () => {
    const rendered = formatStatus(STATUS);
    expect(rendered).toContain('Last dashboard update: none yet');
    expect(rendered).toContain('Dashboard jobs: 0 pending · 0 need review · 0 dead');
  });
});

describe('client REST retries and status diagnostics (Issue #9, P1-R13, P1-R14)', () => {
  it('disables discord.js REST retries: dashboard operations are single-attempt by design', () => {
    const { logger } = recordingLogger();
    const client = createDiscordClient({
      token: 'x'.repeat(59),
      clientId: FIXTURES.clientId,
      guildId: FIXTURES.guildId,
      logger,
      getStatus: () => STATUS,
    });
    // `client.options.rest` carries the RESTOptions passed at
    // construction; retries must be 0, not the discord.js default 3.
    expect((client.options.rest as { retries?: number } | undefined)?.retries).toBe(0);
    client.destroy();
  });

  it('renders the diagnostics line only when diagnostics exist, never a raw URL', () => {
    const clean = formatStatus(STATUS);
    expect(clean).toContain('Dashboard diagnostics: none');
    const withDiagnostics = formatStatus({
      ...STATUS,
      dashboardDiagnostics: [
        { field: 'twitchUrl', reason: 'invalid-url' },
        { field: 'vodUrl', reason: 'url-too-long' },
      ],
    });
    expect(withDiagnostics).toContain(
      'Dashboard diagnostics: twitchUrl=invalid-url, vodUrl=url-too-long',
    );
    expect(withDiagnostics).not.toContain('http');
  });
});

describe('formatStatus — tombstone state (Slice 5, P1-12)', () => {
  it('reports a healthy key and no deletions', () => {
    const text = formatStatus(STATUS);
    expect(text).toContain('Tombstone key: ok');
    expect(text).toContain(
      'Tombstone file: none yet (no deletions recorded) · 0 unfinished purge(s)',
    );
  });

  it('reports a missing key loudly', () => {
    const text = formatStatus({
      ...STATUS,
      tombstones: { ...STATUS.tombstones, keyState: 'missing' },
    });
    expect(text).toContain('Tombstone key: MISSING — purge and publishing refused');
  });

  it('reports an invalid key, a lost key, and an acknowledged loss distinctly', () => {
    const invalid = formatStatus({
      ...STATUS,
      tombstones: { ...STATUS.tombstones, keyState: 'invalid' },
    });
    expect(invalid).toContain('Tombstone key: INVALID — purge and publishing refused');
    const lost = formatStatus({
      ...STATUS,
      tombstones: { ...STATUS.tombstones, keyState: 'lost', unverifiable: 2 },
    });
    expect(lost).toContain('Tombstone key: LOST — old tombstones unverifiable, publishing refused');
    expect(lost).toContain('2 unverifiable');
    const acknowledged = formatStatus({
      ...STATUS,
      tombstones: { ...STATUS.tombstones, keyState: 'lost-acknowledged', unverifiable: 2 },
    });
    expect(acknowledged).toContain(
      'Tombstone key: loss acknowledged — old tombstones unverifiable, publishing refused',
    );
  });

  it('reports a corrupt file, unfinished purges, and a standing restore marker', () => {
    const text = formatStatus({
      ...STATUS,
      tombstones: {
        keyState: 'ok',
        fileState: 'corrupt',
        unfinished: 1,
        unverifiable: 0,
        restorePending: true,
        degraded: false,
      },
    });
    expect(text).toContain(
      'Tombstone file: CORRUPT — purge and publishing refused · 1 unfinished purge(s)',
    );
    expect(text).toContain('RESTORE PENDING — publishing refused until tombstones are re-applied');
  });

  it('reports a latched-degraded ledger distinctly (P1-R21 follow-up, D-P1-58)', () => {
    const text = formatStatus({
      ...STATUS,
      tombstones: { ...STATUS.tombstones, degraded: true },
    });
    expect(text).toContain(
      'DEGRADED — tombstone persistence unverified, publishing refused until the ledger is verified',
    );
  });
});

it('reports ambiguous Twitch history without changing the Phase 1 ledger status', () => {
  const status = formatStatus({
    ...STATUS,
    tombstones: { ...STATUS.tombstones, fileState: 'ok', twitchHistoryDegraded: true },
  });
  expect(status).toContain('Twitch history: DEGRADED — purge completion evidence unavailable');
  expect(status).toContain('Tombstone file: ok');
  expect(status).not.toContain('publishing refused');
});

it('surfaces announcement queue and reconciliation outcomes', () => {
  const status = formatStatus({
    ...STATUS,
    announcementJobs: {
      pending: 2,
      dispatching: 1,
      needsReview: 3,
      dead: 1,
      recovery: { delivered: 7, missing: 4, uncertain: 5 },
    },
  });
  expect(status).toContain('Announcement jobs: 2 pending · 1 dispatching · 3 need review · 1 dead');
  expect(status).toContain('Announcement recovery: 7 adopted · 4 confirmed missing · 5 uncertain');
});
