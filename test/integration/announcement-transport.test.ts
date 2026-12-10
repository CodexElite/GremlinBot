import { rmSync } from 'node:fs';
import { DiscordAPIError, RateLimitError } from 'discord.js';
import { afterEach, expect, it, vi } from 'vitest';
import { SettingsService } from '../../src/config/settings-service.js';
import { InstanceLock } from '../../src/core/instance-lock.js';
import { AuditRepository } from '../../src/db/repositories/audit-repository.js';
import { OutboxRepository } from '../../src/db/repositories/outbox-repository.js';
import { SettingsRepository } from '../../src/db/repositories/settings-repository.js';
import {
  DiscordAnnouncementGateway,
  type AnnouncementRest,
} from '../../src/discord/announcement-gateway.js';
import { LifecycleExecutor } from '../../src/modules/dashboard/executor.js';
import { handleAdminCommand, type AdminCommandContext } from '../../src/modules/admin/commands.js';
import {
  AnnouncementDispatcher,
  announcementDispatchEnabled,
} from '../../src/modules/publications/announcement-dispatcher.js';
import { ManualAnnouncements } from '../../src/modules/publications/manual-announcements.js';
import { createTestDb, FIXTURES, makeTestTombstones, testLogger } from '../helpers.js';

/**
 * Issue #40 transport wiring: the production Discord adapter and its
 * composition contract, exercised against mocked REST responses in
 * Discord's actual shape. No live Discord call is made; unexpected
 * REST calls fail the test.
 */

const base = Date.UTC(2026, 11, 10);
const channel = FIXTURES.channelId;
const bot = '999999999999999999';
const owner = { id: FIXTURES.ownerId, tier: 'owner' as const };
const signal = () => new AbortController().signal;

const discordMessage = (id: string, marker: string, at = base) => ({
  id,
  channel_id: channel,
  author: { id: bot, username: 'Fixture bot', bot: true },
  timestamp: new Date(at).toISOString(),
  content: '',
  embeds: [{ type: 'rich', title: 'Announcement', footer: { text: marker } }],
});

const apiError = (status: number, code = 50001) =>
  new DiscordAPIError(
    { code, message: 'fixture error' },
    code,
    status,
    'POST',
    'https://discord.com/api/v10/channels/fixture/messages',
    {},
  );

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const db = createTestDb();
  cleanups.push(() => db.close());
  let now = base;
  const clock = { now: () => now, nowMs: () => now, monotonicMs: () => now - base };
  const { store: tombstones, dir } = makeTestTombstones(clock);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const audit = new AuditRepository(db);
  const settings = new SettingsService(db, new SettingsRepository(db), audit, testLogger);
  settings.set('announcements_channel_id', channel, owner);
  settings.set('moderator_role_id', FIXTURES.roleId, owner);
  const outbox = new OutboxRepository(db);
  const lock = new InstanceLock(db, 30, testLogger, clock);
  expect(lock.acquire()).toBe(true);
  const executor = new LifecycleExecutor();
  let unexpected = 0;
  cleanups.push(() => expect(unexpected).toBe(0));
  const rest = {
    post: vi.fn<AnnouncementRest['post']>(async () => {
      unexpected += 1;
      throw new Error('unexpected POST');
    }),
    get: vi.fn<AnnouncementRest['get']>(async () => {
      unexpected += 1;
      throw new Error('unexpected history read');
    }),
  };
  const gateway = new DiscordAnnouncementGateway({
    token: 'x'.repeat(59),
    botUserId: () => bot,
    rest,
  });
  const dispatcher = new AnnouncementDispatcher({
    db,
    clock,
    lock,
    tombstones,
    settings,
    audit,
    runExclusive: (work) => executor.run(work),
    guildId: FIXTURES.guildId,
    gateway,
  });
  const manual = new ManualAnnouncements({
    db,
    settings,
    audit,
    clock,
    tombstones,
    guildId: FIXTURES.guildId,
    verifyOwnership: () => lock.verifyOwnership(),
    runExclusive: (work) => executor.run(work),
  });
  const announcements = () =>
    db
      .prepare("SELECT idempotency_key, state, payload FROM outbox_jobs WHERE kind = 'announce'")
      .all() as Array<{ idempotency_key: string; state: string; payload: string }>;
  return {
    db,
    clock,
    setTime: (time: number) => {
      now = time;
    },
    tombstones,
    audit,
    settings,
    outbox,
    lock,
    rest,
    gateway,
    dispatcher,
    manual,
    announcements,
  };
}

it('classifies send outcomes conservatively', async () => {
  const f = fixture();
  const body = {
    embeds: [{ title: 'Announcement', footer: { text: 'announce:manual:1' } }] as [
      { title: string; footer: { text: string } },
    ],
    allowed_mentions: { parse: [] as [] },
  };
  f.rest.post.mockResolvedValueOnce(discordMessage('900000000000000001', 'announce:manual:1'));
  await expect(f.gateway.send(channel, body, signal())).resolves.toMatchObject({
    kind: 'accepted',
  });
  // The exact body, including the mentions policy, reaches REST verbatim.
  expect(f.rest.post.mock.calls[0]?.[1].body).toBe(body);

  f.rest.post.mockRejectedValueOnce(apiError(403));
  await expect(f.gateway.send(channel, body, signal())).resolves.toEqual({
    kind: 'not-delivered',
    permanent: true,
  });

  f.rest.post.mockRejectedValueOnce(
    new RateLimitError({
      timeToReset: 5_000,
      limit: 5,
      method: 'POST',
      hash: 'fixture',
      url: 'https://discord.com/api/v10/channels/fixture/messages',
      route: '/channels/:id/messages',
      majorParameter: channel,
      global: false,
      retryAfter: 5_000,
      sublimitTimeout: 0,
      scope: 'user',
    }),
  );
  await expect(f.gateway.send(channel, body, signal())).resolves.toEqual({
    kind: 'not-delivered',
    retryAfterMs: 5_000,
  });

  f.rest.post.mockRejectedValueOnce(apiError(500, 0));
  await expect(f.gateway.send(channel, body, signal())).resolves.toEqual({ kind: 'unknown' });

  f.rest.post.mockRejectedValueOnce(new Error('socket hang up'));
  await expect(f.gateway.send(channel, body, signal())).resolves.toEqual({ kind: 'unknown' });
});

it('pages history with authoritative exhaustion only on a short page', async () => {
  const f = fixture();
  const full = Array.from({ length: 100 }, (_, i) =>
    discordMessage(String(900000000000000100n - BigInt(i)), 'other'),
  );
  f.rest.get.mockResolvedValueOnce(full).mockResolvedValueOnce(full.slice(0, 3));
  await expect(f.gateway.history(channel, undefined, signal())).resolves.toMatchObject({
    exhausted: false,
  });
  const page = await f.gateway.history(channel, '900000000000000001', signal());
  expect(page.exhausted).toBe(true);
  expect(page.messages).toHaveLength(3);
  expect(f.rest.get.mock.calls[1]?.[1].query.get('before')).toBe('900000000000000001');
  expect(f.rest.get.mock.calls[1]?.[1].query.get('limit')).toBe('100');

  f.rest.get.mockRejectedValueOnce(apiError(403));
  await expect(f.gateway.history(channel, undefined, signal())).rejects.toThrow();
});

it('dispatches a manual announcement once and suppresses duplicates', async () => {
  const f = fixture();
  f.settings.set('announcement_collection_enabled', 'true', owner);
  expect(announcementDispatchEnabled(f.settings)).toBe(true);
  await f.manual.enqueue(owner, '111111111111111111', 'Fixture announcement');
  f.rest.post.mockResolvedValueOnce(
    discordMessage('900000000000000002', 'announce:manual:111111111111111111'),
  );
  await f.dispatcher.poll(signal());
  expect(f.announcements()).toEqual([expect.objectContaining({ state: 'delivered' })]);
  expect(f.db.prepare('SELECT message_id, published_at FROM publications').get()).toMatchObject({
    message_id: '900000000000000002',
    published_at: base,
  });
  // A second poll makes no second POST.
  await f.dispatcher.poll(signal());
  expect(f.rest.post).toHaveBeenCalledOnce();
});

it('dispatches an automatic stream announcement through the same transport', async () => {
  const f = fixture();
  const stream = f.db
    .prepare("INSERT INTO streams(twitch_stream_id, started_at) VALUES ('fixture-stream', ?)")
    .run(base);
  const streamId = Number(stream.lastInsertRowid);
  const marker = 'announce:stream:fixture-stream';
  f.db
    .prepare(
      "INSERT INTO publications(type, stream_id, channel_id, idempotency_key) VALUES ('announcement', ?, ?, ?)",
    )
    .run(streamId, channel, marker);
  f.db
    .prepare(
      "INSERT INTO outbox_jobs(idempotency_key, kind, payload, created_at, updated_at) VALUES (?, 'announce', ?, ?, ?)",
    )
    .run(
      marker,
      JSON.stringify({
        guildId: FIXTURES.guildId,
        channelId: channel,
        marker,
        streamId,
        recovered: false,
      }),
      base,
      base,
    );
  f.rest.post.mockResolvedValueOnce(discordMessage('900000000000000003', marker));
  await f.dispatcher.poll(signal());
  expect(f.announcements()).toEqual([expect.objectContaining({ state: 'delivered' })]);
  const sentBody = f.rest.post.mock.calls[0]?.[1].body as {
    allowed_mentions: { parse: string[] };
    embeds: Array<{ footer: { text: string } }>;
  };
  expect(sentBody.allowed_mentions).toEqual({ parse: [] });
  expect(sentBody.embeds[0]?.footer.text).toBe(marker);
});

it('adopts the exact history match after an ambiguous send outcome', async () => {
  const f = fixture();
  f.settings.set('announcement_collection_enabled', 'true', owner);
  await f.manual.enqueue(owner, '222222222222222222', 'Ambiguous fixture');
  f.rest.post.mockRejectedValueOnce(new Error('socket hang up'));
  f.rest.get.mockResolvedValueOnce([
    discordMessage('900000000000000004', 'announce:manual:222222222222222222'),
  ]);
  await f.dispatcher.poll(signal());
  expect(f.rest.post).toHaveBeenCalledOnce();
  expect(f.announcements()).toEqual([expect.objectContaining({ state: 'delivered' })]);
  expect(f.db.prepare('SELECT message_id FROM publications').get()).toMatchObject({
    message_id: '900000000000000004',
  });
});

it('parks an ambiguous outcome when history cannot prove the result', async () => {
  const f = fixture();
  f.settings.set('announcement_collection_enabled', 'true', owner);
  await f.manual.enqueue(owner, '333333333333333333', 'Unprovable fixture');
  f.rest.post.mockRejectedValueOnce(new Error('socket hang up'));
  f.rest.get.mockRejectedValueOnce(apiError(403));
  await f.dispatcher.poll(signal());
  expect(f.rest.post).toHaveBeenCalledOnce();
  expect(f.announcements()).toEqual([expect.objectContaining({ state: 'needs_review' })]);
  expect(f.outbox.parkedJobIds('announce')).toHaveLength(1);
});

it('keeps dispatch disabled until the owner enables collection', () => {
  const f = fixture();
  expect(announcementDispatchEnabled(f.settings)).toBe(false);
  f.settings.set('announcement_collection_enabled', 'false', owner);
  expect(announcementDispatchEnabled(f.settings)).toBe(false);
  f.settings.set('announcement_collection_enabled', 'true', owner);
  expect(announcementDispatchEnabled(f.settings)).toBe(true);
});

it('routes /announce-review recheck through the dispatcher disposition', async () => {
  const f = fixture();
  f.settings.set('announcement_collection_enabled', 'true', owner);
  await f.manual.enqueue(owner, '444444444444444444', 'Parked fixture');
  f.rest.post.mockRejectedValueOnce(new Error('socket hang up'));
  f.rest.get.mockRejectedValueOnce(apiError(403));
  await f.dispatcher.poll(signal());
  const [parkedId] = f.outbox.parkedJobIds('announce');
  expect(parkedId).toBeDefined();

  const ctx = {
    settings: f.settings,
    outbox: f.outbox,
    audit: f.audit,
    logger: testLogger,
    clock: f.clock,
    guildId: FIXTURES.guildId,
    announcementReview: f.dispatcher,
  } as unknown as AdminCommandContext;
  const replies: string[] = [];
  const interaction = {
    commandName: 'announce-review',
    guildId: FIXTURES.guildId,
    guild: { ownerId: FIXTURES.ownerId },
    user: { id: FIXTURES.ownerId },
    member: { roles: [] },
    options: {
      getSubcommand: () => 'recheck',
      getSubcommandGroup: () => null,
      getInteger: () => parkedId,
      getString: () => null,
    },
    deferReply: vi.fn(async () => undefined),
    editReply: vi.fn(async (payload: { content: string }) => {
      replies.push(payload.content);
    }),
    reply: vi.fn(async (payload: { content: string }) => {
      replies.push(payload.content);
    }),
  };
  f.rest.get.mockResolvedValueOnce([
    discordMessage('900000000000000005', 'announce:manual:444444444444444444'),
  ]);
  await handleAdminCommand(interaction as never, ctx);
  expect(f.announcements()).toEqual([expect.objectContaining({ state: 'delivered' })]);
  expect(replies).toEqual([expect.stringContaining(`#${parkedId}: delivered`)]);
});
