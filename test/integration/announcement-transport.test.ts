import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
import { AnnouncementPoller } from '../../src/modules/publications/announcement-poller.js';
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
    get: vi.fn<AnnouncementRest['get']>(async (route) => {
      // Destination verification reads the channel; anything else is
      // a history read the test must script explicitly.
      if (route === `/channels/${channel}`) return { id: channel, guild_id: FIXTURES.guildId };
      unexpected += 1;
      throw new Error('unexpected history read');
    }),
  };
  let historyReadable = true;
  let permissionChecks = 0;
  let permissionScript: boolean[] | undefined;
  const gateway = new DiscordAnnouncementGateway({
    token: 'x'.repeat(59),
    guildId: FIXTURES.guildId,
    botUserId: () => bot,
    canReadHistory: async () => {
      permissionChecks += 1;
      return permissionScript?.shift() ?? historyReadable;
    },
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
  /** Script history pages; destination-verification reads stay routed. */
  const scriptHistory = (...pages: Array<unknown>) => {
    const queue = [...pages];
    rest.get.mockImplementation(async (route) => {
      if (route === `/channels/${channel}`) return { id: channel, guild_id: FIXTURES.guildId };
      const page = queue.shift();
      if (page === undefined) {
        unexpected += 1;
        throw new Error('unexpected history read');
      }
      if (page instanceof Error) throw page;
      return page;
    });
  };
  return {
    db,
    clock,
    setTime: (time: number) => {
      now = time;
    },
    setHistoryReadable: (readable: boolean) => {
      historyReadable = readable;
    },
    scriptPermission: (...sequence: boolean[]) => {
      permissionScript = [...sequence];
    },
    permissionChecks: () => permissionChecks,
    tombstoneDir: dir,
    executor,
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
    scriptHistory,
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
  f.scriptHistory(full, full.slice(0, 3), apiError(403));
  await expect(f.gateway.history(channel, undefined, signal())).resolves.toMatchObject({
    exhausted: false,
  });
  const page = await f.gateway.history(channel, '900000000000000001', signal());
  expect(page.exhausted).toBe(true);
  expect(page.messages).toHaveLength(3);
  const messageCalls = f.rest.get.mock.calls.filter(([route]) => route.endsWith('/messages'));
  expect(messageCalls[1]?.[1].query?.get('before')).toBe('900000000000000001');
  expect(messageCalls[1]?.[1].query?.get('limit')).toBe('100');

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
  f.scriptHistory([discordMessage('900000000000000004', 'announce:manual:222222222222222222')]);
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
  f.scriptHistory(apiError(403));
  await f.dispatcher.poll(signal());
  expect(f.rest.post).toHaveBeenCalledOnce();
  expect(f.announcements()).toEqual([expect.objectContaining({ state: 'needs_review' })]);
  expect(f.outbox.jobIdsByState('announce', 'needs_review')).toHaveLength(1);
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
  f.scriptHistory(apiError(403));
  await f.dispatcher.poll(signal());
  const [parkedId] = f.outbox.jobIdsByState('announce', 'needs_review');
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
  f.scriptHistory([discordMessage('900000000000000005', 'announce:manual:444444444444444444')]);
  await handleAdminCommand(interaction as never, ctx);
  expect(f.announcements()).toEqual([expect.objectContaining({ state: 'delivered' })]);
  expect(replies).toEqual([expect.stringContaining(`#${parkedId}: delivered`)]);
});

const body = {
  embeds: [{ title: 'Announcement', footer: { text: 'announce:manual:9' } }] as [
    { title: string; footer: { text: string } },
  ],
  allowed_mentions: { parse: [] as [] },
};

it('fails closed when the pinned destination is foreign or unverifiable', async () => {
  const f = fixture();
  f.rest.get.mockImplementation(async () => ({ id: channel, guild_id: '888888888888888888' }));
  await expect(f.gateway.send(channel, body, signal())).resolves.toEqual({
    kind: 'not-delivered',
    permanent: true,
  });
  expect(f.rest.post).not.toHaveBeenCalled();
  await expect(f.gateway.history(channel, undefined, signal())).rejects.toThrow();

  f.rest.get.mockImplementation(async () => {
    throw apiError(403);
  });
  await expect(f.gateway.send(channel, body, signal())).resolves.toEqual({
    kind: 'not-delivered',
  });
  expect(f.rest.post).not.toHaveBeenCalled();
});

it('verifies each destination channel separately and caches verified channels', async () => {
  const f = fixture();
  const otherChannel = '777777777777777777';
  f.rest.get.mockImplementation(async (route) => ({
    id: route.split('/')[2],
    guild_id: FIXTURES.guildId,
  }));
  f.rest.post.mockResolvedValue(discordMessage('900000000000000010', 'announce:manual:9'));
  await f.gateway.send(channel, body, signal());
  await f.gateway.send(channel, body, signal());
  await f.gateway.send(otherChannel, body, signal());
  const channelReads = f.rest.get.mock.calls.filter(([route]) => !route.endsWith('/messages'));
  expect(channelReads.map(([route]) => route)).toEqual([
    `/channels/${channel}`,
    `/channels/${otherChannel}`,
  ]);
});

it('parks instead of trusting permission-filtered history evidence', async () => {
  const f = fixture();
  f.settings.set('announcement_collection_enabled', 'true', owner);
  await f.manual.enqueue(owner, '555555555555555555', 'Filtered fixture');
  f.rest.post.mockRejectedValueOnce(new Error('socket hang up'));
  f.setHistoryReadable(false);
  await f.dispatcher.poll(signal());
  expect(f.announcements()).toEqual([expect.objectContaining({ state: 'needs_review' })]);
});

it('parks when history access is lost during the second page read', async () => {
  const f = fixture();
  f.settings.set('announcement_collection_enabled', 'true', owner);
  await f.manual.enqueue(owner, '666666666666666666', 'Uniqueness fixture');
  f.rest.post.mockRejectedValueOnce(new Error('socket hang up'));
  // Descending IDs, newest first, exact match mid-page: uniqueness
  // requires the second page, so the search must actually reach it.
  const fullPage = Array.from({ length: 100 }, (_, i) => {
    const id = String(900000000000000200n - BigInt(i));
    return discordMessage(
      id,
      id === '900000000000000150' ? 'announce:manual:666666666666666666' : 'other',
    );
  });
  f.scriptHistory(fullPage, []);
  // Page 1: readable before and after. Page 2: readable before,
  // revoked during the read — the empty page proves nothing.
  f.scriptPermission(true, true, true, false);
  await f.dispatcher.poll(signal());
  expect(f.permissionChecks()).toBe(4);
  const [job] = f.announcements();
  expect(job?.state).toBe('needs_review');
  expect(JSON.parse(job?.payload ?? '{}')).toMatchObject({ parkedReason: 'history-unavailable' });
});

it('coalesces overlapping polls and rechecks the gate inside the executor', async () => {
  const f = fixture();
  f.settings.set('announcement_collection_enabled', 'true', owner);
  await f.manual.enqueue(owner, '777777777777777777', 'Queued fixture');
  const poller = new AnnouncementPoller({
    dispatcher: f.dispatcher,
    settings: f.settings,
    isConnected: () => true,
    onLockLost: () => undefined,
  });
  // Occupy the shared executor, queue a poll behind it, then disable
  // collection before the poll's turn arrives.
  let release!: () => void;
  const occupied = f.executor.run(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const queued = poller.tick();
  await poller.tick(); // coalesced: returns without queueing more work
  f.settings.set('announcement_collection_enabled', 'false', owner);
  release();
  await occupied;
  await queued;
  expect(f.rest.post).not.toHaveBeenCalled();
  expect(f.announcements()).toEqual([expect.objectContaining({ state: 'pending' })]);
});

it('bounds transport lifetime without proving non-delivery or losing ownership', async () => {
  const f = fixture();
  f.settings.set('announcement_collection_enabled', 'true', owner);
  await f.manual.enqueue(owner, '888888888888888888', 'Stalled fixture');
  f.rest.post.mockImplementation(
    (_route, options) =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  );
  const poller = new AnnouncementPoller({
    dispatcher: f.dispatcher,
    settings: f.settings,
    isConnected: () => true,
    onLockLost: () => {
      throw new Error('lock must not be lost on timeout');
    },
    timeoutMs: 25,
  });
  await poller.tick();
  // The durable ambiguous claim survives for recovery; nothing is
  // dead-lettered and ownership is intact.
  expect(f.announcements()).toEqual([expect.objectContaining({ state: 'dispatching' })]);
  expect(f.lock.isOwner).toBe(true);
  expect(f.outbox.jobIdsByState('announce', 'dispatching')).toHaveLength(1);
});

it('recovers an interrupted dispatching row owner-only, without posting', async () => {
  const f = fixture();
  f.settings.set('announcement_collection_enabled', 'true', owner);
  await f.manual.enqueue(owner, '999999999999999999', 'Interrupted fixture');
  f.rest.post.mockImplementation(
    (_route, options) =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  );
  const poller = new AnnouncementPoller({
    dispatcher: f.dispatcher,
    settings: f.settings,
    isConnected: () => true,
    onLockLost: () => undefined,
    timeoutMs: 25,
  });
  await poller.tick();
  const [jobId] = f.outbox.jobIdsByState('announce', 'dispatching');
  expect(jobId).toBeDefined();
  // Collection off: ordinary polling cannot reconcile; owner recovery can.
  f.settings.set('announcement_collection_enabled', 'false', owner);
  const moderator = {
    userId: FIXTURES.moderatorId,
    guildOwnerId: FIXTURES.guildId,
    roleIds: [FIXTURES.roleId],
    memberPresent: true,
  };
  await expect(
    f.dispatcher.disposition(moderator, jobId as number, 'recheck', signal()),
  ).rejects.toThrow();
  const guildOwner = {
    userId: FIXTURES.ownerId,
    guildOwnerId: FIXTURES.ownerId,
    roleIds: [],
    memberPresent: true,
  };
  await expect(
    f.dispatcher.disposition(guildOwner, jobId as number, 'abandon', signal()),
  ).rejects.toThrow();
  f.scriptHistory([discordMessage('900000000000000012', 'announce:manual:999999999999999999')]);
  await f.dispatcher.disposition(guildOwner, jobId as number, 'recheck', signal());
  expect(f.announcements()).toEqual([expect.objectContaining({ state: 'delivered' })]);
  expect(f.rest.post).toHaveBeenCalledOnce(); // the original attempt only
});

it('parks an interrupted row when recovery history is unknown', async () => {
  const f = fixture();
  f.settings.set('announcement_collection_enabled', 'true', owner);
  await f.manual.enqueue(owner, '121212121212121212', 'Unknown fixture');
  f.db
    .prepare(
      "UPDATE outbox_jobs SET state = 'dispatching', attempts = 1, claimed_by = 'dead-instance', claiming_epoch = 1, claimed_at = ?, payload = json_set(payload, '$.sendStarted', json('true')) WHERE kind = 'announce'",
    )
    .run(base);
  const [jobId] = f.outbox.jobIdsByState('announce', 'dispatching');
  f.scriptHistory(apiError(403));
  await f.dispatcher.disposition(
    { userId: FIXTURES.ownerId, guildOwnerId: FIXTURES.ownerId, roleIds: [], memberPresent: true },
    jobId as number,
    'recheck',
    signal(),
  );
  expect(f.announcements()).toEqual([expect.objectContaining({ state: 'needs_review' })]);
  expect(f.rest.post).not.toHaveBeenCalled();
});

it('keeps an unreadable error body ambiguous instead of inferring status', async () => {
  const f = fixture();
  f.rest.post.mockRejectedValueOnce(new SyntaxError('Unexpected end of JSON input'));
  await expect(f.gateway.send(channel, body, signal())).resolves.toEqual({ kind: 'unknown' });
});

it('reasserts activation immediately before the POST, after destination lookup', async () => {
  const f = fixture();
  f.settings.set('announcement_collection_enabled', 'true', owner);
  await f.manual.enqueue(owner, '131313131313131313', 'Disable-during-lookup fixture');
  f.rest.get.mockImplementation(async (route) => {
    if (route === `/channels/${channel}`) {
      f.settings.set('announcement_collection_enabled', 'false', owner);
      return { id: channel, guild_id: FIXTURES.guildId };
    }
    throw new Error('unexpected history read');
  });
  const poller = new AnnouncementPoller({
    dispatcher: f.dispatcher,
    settings: f.settings,
    isConnected: () => true,
    onLockLost: () => undefined,
  });
  await poller.tick();
  expect(f.rest.post).not.toHaveBeenCalled();
  // Claim preserved as ambiguous evidence for owner recovery.
  expect(f.announcements()).toEqual([expect.objectContaining({ state: 'dispatching' })]);
});

it('propagates ownership loss during destination lookup instead of posting', async () => {
  const f = fixture();
  f.settings.set('announcement_collection_enabled', 'true', owner);
  await f.manual.enqueue(owner, '141414141414141414', 'Ownership fixture');
  f.rest.get.mockImplementation(async (route) => {
    if (route === `/channels/${channel}`) {
      f.lock.release();
      const replacement = new InstanceLock(f.db, 30, testLogger, f.clock);
      expect(replacement.acquire()).toBe(true);
      return { id: channel, guild_id: FIXTURES.guildId };
    }
    throw new Error('unexpected history read');
  });
  await expect(f.dispatcher.poll(signal())).rejects.toThrow(/ownership lost/i);
  expect(f.rest.post).not.toHaveBeenCalled();
});

it('reasserts the privacy gate immediately before the POST', async () => {
  const f = fixture();
  f.settings.set('announcement_collection_enabled', 'true', owner);
  await f.manual.enqueue(owner, '151515151515151515', 'Privacy fixture');
  f.rest.get.mockImplementation(async (route) => {
    if (route === `/channels/${channel}`) {
      writeFileSync(join(f.tombstoneDir, 'restore-pending.json'), '{}');
      return { id: channel, guild_id: FIXTURES.guildId };
    }
    throw new Error('unexpected history read');
  });
  await f.dispatcher.poll(signal());
  expect(f.rest.post).not.toHaveBeenCalled();
  expect(f.announcements()).toEqual([expect.objectContaining({ state: 'dispatching' })]);
});

it('bounds a stalled permission lookup by the abort deadline', async () => {
  const gateway = new DiscordAnnouncementGateway({
    token: 'x'.repeat(59),
    guildId: FIXTURES.guildId,
    botUserId: () => bot,
    canReadHistory: () => new Promise<boolean>(() => undefined),
    rest: {
      post: async () => {
        throw new Error('unexpected POST');
      },
      get: async () => ({ id: channel, guild_id: FIXTURES.guildId }),
    },
  });
  await expect(gateway.history(channel, undefined, AbortSignal.timeout(25))).rejects.toThrow(
    /aborted/,
  );
});
