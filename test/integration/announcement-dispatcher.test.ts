import { ManualAnnouncements } from '../../src/modules/publications/manual-announcements.js';
import { LifecycleExecutor } from '../../src/modules/dashboard/executor.js';
import { afterEach, expect, it, vi } from 'vitest';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LockLostError } from '../../src/core/errors.js';
import { InstanceLock } from '../../src/core/instance-lock.js';
import { SettingsService } from '../../src/config/settings-service.js';
import { AuditRepository } from '../../src/db/repositories/audit-repository.js';
import { OutboxRepository } from '../../src/db/repositories/outbox-repository.js';
import { SettingsRepository } from '../../src/db/repositories/settings-repository.js';
import {
  AnnouncementDispatcher,
  type AnnouncementGateway,
} from '../../src/modules/publications/index.js';
import { searchAnnouncement } from '../../src/modules/publications/announcement-history.js';
import { createTestDb, FIXTURES, makeTestTombstones, testLogger } from '../helpers.js';
import { RESTORE_MARKER_FILENAME } from '../../src/core/tombstones.js';
import { resolveActorTier } from '../../src/modules/admin/tiers.js';

const base = Date.UTC(2026, 11, 4);
const channel = FIXTURES.channelId;
const bot = '999999999999999999';
const marker = 'announce:stream:fixture-stream';
const msg = (
  id = '900000000000000099',
  at = base,
  footer = marker,
  author = bot,
  channelId: string = channel,
) => ({
  id,
  channel_id: channelId,
  author: { id: author, username: 'Fixture bot', bot: author === bot },
  timestamp: new Date(at).toISOString(),
  content: '',
  embeds: [{ type: 'rich', title: 'Live now', footer: { text: footer } }],
  thread: { id: '900000000000000098', type: 11 },
});
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture() {
  const db = createTestDb();
  cleanups.push(() => db.close());
  let now = base;
  const clock = { now: () => now, nowMs: () => now, monotonicMs: () => now - base };
  const setTime = (time: number) => {
    now = time;
  };
  const { store: tombstones, dir } = makeTestTombstones(clock);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const audit = new AuditRepository(db);
  const settings = new SettingsService(db, new SettingsRepository(db), audit, testLogger);
  const outbox = new OutboxRepository(db);
  const stream = db
    .prepare("INSERT INTO streams(twitch_stream_id, started_at) VALUES ('fixture-stream', ?)")
    .run(base);
  const streamId = Number(stream.lastInsertRowid);
  db.prepare(
    "INSERT INTO publications(type, stream_id, channel_id, idempotency_key) VALUES ('announcement', ?, ?, ?)",
  ).run(streamId, channel, marker);
  const payload = JSON.stringify({
    guildId: FIXTURES.guildId,
    channelId: channel,
    marker,
    streamId,
    recovered: false,
  });
  const { lastInsertRowid } = db
    .prepare(
      "INSERT INTO outbox_jobs(idempotency_key, kind, payload, created_at, updated_at) VALUES (?, 'announce', ?, ?, ?)",
    )
    .run(marker, payload, base, base);
  const id = Number(lastInsertRowid);
  const executor = new LifecycleExecutor();
  let held = false;
  let unexpected = 0;
  cleanups.push(() => expect(unexpected).toBe(0));
  const gateway = {
    botUserId: bot,
    send: vi.fn<AnnouncementGateway['send']>(async () => {
      unexpected += 1;
      throw Error('unexpected POST');
    }),
    history: vi.fn<AnnouncementGateway['history']>(async () => {
      unexpected += 1;
      throw Error('unexpected history');
    }),
  };
  const lock = new InstanceLock(db, 30, testLogger, clock);
  expect(lock.acquire()).toBe(true);
  const makeDispatcher = (owner = lock) =>
    new AnnouncementDispatcher({
      db,
      lock: owner,
      tombstones,
      audit,
      settings,
      clock,
      guildId: FIXTURES.guildId,
      gateway,
      runExclusive: (work) =>
        executor.run(async () => {
          expect(held).toBe(false);
          held = true;
          try {
            return await work();
          } finally {
            held = false;
          }
        }),
    });
  const signal = new AbortController().signal;
  const job = () => outbox.getById(id);
  const publication = () =>
    db.prepare('SELECT message_id, thread_id, published_at FROM publications').get();
  const nextOwner = () => {
    lock.release();
    const replacement = new InstanceLock(db, 30, testLogger, clock);
    expect(replacement.acquire()).toBe(true);
    return makeDispatcher(replacement);
  };
  return {
    db,
    tombstones,
    dir,
    gateway,
    makeDispatcher,
    nextOwner,
    lock,
    job,
    publication,
    setTime,
    signal,
    settings,
    id,
    inExecutor: () => held,
    runPurge: <T>(work: () => Promise<T>) => executor.run(work),
  };
}

it('fences a durable attempt and sends the exact marker to the pinned channel', async () => {
  const f = fixture();
  f.settings.set('announcements_channel_id', '777777777777777777', {
    id: FIXTURES.ownerId,
    tier: 'owner',
  });
  f.gateway.send.mockImplementationOnce(async (target, body, signal) => {
    expect(f.inExecutor()).toBe(true);
    expect(signal.aborted).toBe(false);
    expect(target).toBe(channel);
    expect(body).toEqual({
      embeds: [{ title: 'Live now', footer: { text: marker } }],
      allowed_mentions: { parse: [] },
    });
    expect(f.job()).toMatchObject({
      attempts: 1,
      state: 'dispatching',
      claimed_by: f.lock.instanceId,
      claiming_epoch: f.lock.ownershipEpoch,
    });
    expect(JSON.parse(f.job()!.payload).sendStarted).toBe(true);
    expect(f.publication()).toMatchObject({ message_id: null });
    return { kind: 'accepted', message: msg() };
  });
  const worker = f.makeDispatcher();
  await worker.poll(f.signal);
  await worker.poll(f.signal);
  expect(f.job()).toMatchObject({ attempts: 1, state: 'delivered', result_message_id: msg().id });
  expect(f.publication()).toEqual({
    message_id: msg().id,
    thread_id: msg().thread.id,
    published_at: base,
  });
  expect(f.gateway.send).toHaveBeenCalledOnce();
});

it('applies all five P2-D06 attempts and respects the greater Retry-After across a new owner', async () => {
  const f = fixture();
  let current = f.makeDispatcher();
  let now = base;
  for (const [index, delay] of [45_000, 60_000, 120_000, 240_000, 0].entries()) {
    f.gateway.send.mockResolvedValueOnce({
      kind: 'not-delivered',
      retryAfterMs: index === 0 ? 45_000 : 0,
    });
    await current.poll(f.signal);
    expect(f.job()).toMatchObject({
      attempts: index + 1,
      state: delay ? 'pending' : 'dead',
      next_attempt_at: delay ? now + delay : null,
    });
    if (index === 0) current = f.nextOwner();
    if (delay) {
      now += delay;
      f.setTime(now - 1);
      await current.poll(f.signal);
      expect(f.gateway.send).toHaveBeenCalledTimes(index + 1);
      f.setTime(now);
    }
  }
  expect(f.gateway.send).toHaveBeenCalledTimes(5);
});

it('dead-letters a confirmed permanent failure immediately', async () => {
  const f = fixture();
  f.gateway.send.mockResolvedValueOnce({ kind: 'not-delivered', permanent: true });
  await f.makeDispatcher().poll(f.signal);
  expect(f.job()).toMatchObject({ state: 'dead', attempts: 1, next_attempt_at: null });
});

it('recovers a crash before POST only after checking absence', async () => {
  const f = fixture();
  f.db.exec(`CREATE TRIGGER stop_before_send BEFORE UPDATE ON outbox_jobs
    WHEN NEW.kind = 'announce' AND json_extract(NEW.payload, '$.sendStarted') = 1
    BEGIN SELECT RAISE(ABORT, 'fixture crash before POST'); END`);
  await expect(f.makeDispatcher().poll(f.signal)).rejects.toThrow('fixture crash before POST');
  expect(f.job()).toMatchObject({ state: 'dispatching', attempts: 1 });
  expect(f.gateway.send).not.toHaveBeenCalled();
  f.db.exec('DROP TRIGGER stop_before_send');
  const recovered = f.nextOwner();
  f.gateway.history.mockResolvedValueOnce({ messages: [], exhausted: true });
  await recovered.poll(f.signal);
  expect(f.job()).toMatchObject({ state: 'pending', attempts: 1, next_attempt_at: base + 30_000 });
  f.setTime(base + 30_000);
  f.gateway.send.mockResolvedValueOnce({
    kind: 'accepted',
    message: msg(undefined, base + 30_000),
  });
  await recovered.poll(f.signal);
  expect(f.job()?.state).toBe('delivered');
  expect(f.gateway.send).toHaveBeenCalledOnce();
});

it('adopts acceptance after a completion fault without a second send', async () => {
  const f = fixture();
  f.db.exec(`CREATE TRIGGER stop_completion BEFORE UPDATE ON publications
    BEGIN SELECT RAISE(ABORT, 'fixture completion fault'); END`);
  f.gateway.send.mockResolvedValueOnce({ kind: 'accepted', message: msg() });
  await expect(f.makeDispatcher().poll(f.signal)).rejects.toThrow('fixture completion fault');
  expect(f.job()).toMatchObject({ state: 'dispatching', attempts: 1, result_message_id: null });
  expect(f.publication()).toMatchObject({ message_id: null });
  f.db.exec('DROP TRIGGER stop_completion');
  const recovered = f.nextOwner();
  f.gateway.history.mockImplementationOnce(async (target, before) => {
    expect(f.inExecutor()).toBe(true);
    expect(target).toBe(channel);
    expect(before).toBeUndefined();
    expect(f.job()?.claiming_epoch).toBeGreaterThan(1);
    return { messages: [msg()], exhausted: true };
  });
  await recovered.poll(f.signal);
  expect(f.job()).toMatchObject({ state: 'delivered', attempts: 1 });
  expect(f.gateway.send).toHaveBeenCalledOnce();
});

it('allows only the guild owner to perform read-only recheck under a standing restore gate', async () => {
  const f = fixture();
  const streamId = (
    f.db.prepare('SELECT stream_id FROM publications WHERE idempotency_key = ?').get(marker) as {
      stream_id: number;
    }
  ).stream_id;
  writeFileSync(
    join(f.dir, RESTORE_MARKER_FILENAME),
    JSON.stringify({ backup: 'fixture.db', restoredAt: new Date(base).toISOString() }),
  );
  vi.spyOn(f.tombstones, 'hasKnownPublicationGate').mockReturnValue(true);
  f.db.prepare("UPDATE outbox_jobs SET state = 'needs_review', payload = ?").run(
    JSON.stringify({
      guildId: FIXTURES.guildId,
      channelId: channel,
      streamId,
      marker,
      recovered: false,
      sendStarted: false,
    }),
  );
  f.gateway.history.mockResolvedValueOnce({ messages: [msg()], exhausted: true });
  const moderator = {
    userId: FIXTURES.memberId,
    guildOwnerId: FIXTURES.ownerId,
    memberPresent: true,
    roleIds: ['888888888888888888'],
  };
  f.settings.set('moderator_role_id', '888888888888888888', {
    id: FIXTURES.ownerId,
    tier: 'owner',
  });
  expect(resolveActorTier(moderator, f.settings)).toBe('moderator');
  expect(
    resolveActorTier(
      {
        userId: FIXTURES.ownerId,
        guildOwnerId: FIXTURES.ownerId,
        memberPresent: true,
        roleIds: [],
      },
      f.settings,
    ),
  ).toBe('owner');
  await expect(
    f.makeDispatcher().disposition(moderator, f.id, 'recheck', f.signal),
  ).rejects.toThrow('not authorized');
  await expect(
    f.makeDispatcher().disposition(
      {
        userId: FIXTURES.ownerId,
        guildOwnerId: FIXTURES.ownerId,
        memberPresent: true,
        roleIds: [],
      },
      f.id,
      'abandon',
      f.signal,
    ),
  ).rejects.toThrow('not authorized');
  expect(f.gateway.history).not.toHaveBeenCalled();
  expect(f.job()?.state).toBe('needs_review');
  await f.makeDispatcher().disposition(
    {
      userId: FIXTURES.ownerId,
      guildOwnerId: FIXTURES.ownerId,
      memberPresent: true,
      roleIds: [],
    },
    f.id,
    'recheck',
    f.signal,
  );
  expect(f.job()?.state).toBe('delivered');
  expect(f.gateway.send).not.toHaveBeenCalled();
});

it('refuses under-gate recheck when the publication block is not a known privacy gate', async () => {
  const f = fixture();
  writeFileSync(
    join(f.dir, RESTORE_MARKER_FILENAME),
    JSON.stringify({ backup: 'fixture.db', restoredAt: new Date(base).toISOString() }),
  );
  vi.spyOn(f.tombstones, 'hasKnownPublicationGate').mockReturnValue(false);
  await expect(
    f.makeDispatcher().disposition(
      {
        userId: FIXTURES.ownerId,
        guildOwnerId: FIXTURES.ownerId,
        memberPresent: true,
        roleIds: [],
      },
      f.id,
      'recheck',
      f.signal,
    ),
  ).rejects.toThrow('not authorized');
  expect(f.gateway.history).not.toHaveBeenCalled();
  expect(f.job()?.state).toBe('pending');
});

it('parks an incomplete under-gate history read in needs_review with a visible reason', async () => {
  const f = fixture();
  const streamId = (
    f.db.prepare('SELECT stream_id FROM publications WHERE idempotency_key = ?').get(marker) as {
      stream_id: number;
    }
  ).stream_id;
  writeFileSync(
    join(f.dir, RESTORE_MARKER_FILENAME),
    JSON.stringify({ backup: 'fixture.db', restoredAt: new Date(base).toISOString() }),
  );
  vi.spyOn(f.tombstones, 'hasKnownPublicationGate').mockReturnValue(true);
  f.db.prepare("UPDATE outbox_jobs SET state = 'needs_review', payload = ?").run(
    JSON.stringify({
      guildId: FIXTURES.guildId,
      channelId: channel,
      streamId,
      marker,
      recovered: false,
      sendStarted: true,
    }),
  );
  f.gateway.history.mockResolvedValueOnce({ messages: [], exhausted: false });
  await f.makeDispatcher().disposition(
    {
      userId: FIXTURES.ownerId,
      guildOwnerId: FIXTURES.ownerId,
      memberPresent: true,
      roleIds: [],
    },
    f.id,
    'recheck',
    f.signal,
  );
  expect(f.job()?.state).toBe('needs_review');
  expect(JSON.parse(f.job()!.payload)).toMatchObject({ parkedReason: 'empty-incomplete-page' });
  expect(f.gateway.send).not.toHaveBeenCalled();
});

it('parks until explicit disposition when an ambiguous fifth attempt may still arrive', async () => {
  const f = fixture();
  f.db.prepare('UPDATE outbox_jobs SET attempts = 4').run();
  f.gateway.send.mockResolvedValueOnce({ kind: 'unknown' });
  f.gateway.history.mockResolvedValueOnce({ messages: [], exhausted: true });
  const current = f.makeDispatcher();
  await current.poll(f.signal);
  expect(f.job()).toMatchObject({ state: 'needs_review', attempts: 5 });
  const actor = {
    userId: FIXTURES.ownerId,
    guildOwnerId: FIXTURES.ownerId,
    memberPresent: true,
    roleIds: [],
  };
  await expect(
    current.disposition({ ...actor, userId: FIXTURES.memberId }, f.id, 'recheck', f.signal),
  ).rejects.toThrow('not authorized');
  f.gateway.history.mockResolvedValueOnce({ messages: [msg()], exhausted: true });
  await current.disposition(actor, f.id, 'recheck', f.signal);
  expect(f.job()?.state).toBe('delivered');
  expect(f.gateway.send).toHaveBeenCalledOnce();
  expect(
    f.db
      .prepare("SELECT count(*) FROM audit_log WHERE action LIKE 'announcement.disposition%'")
      .pluck()
      .get(),
  ).toBe(2);
});

it('stops on ownership loss after POST and lets only the new owner adopt', async () => {
  const f = fixture();
  let follow: AnnouncementDispatcher | undefined;
  f.gateway.send.mockImplementationOnce(async () => {
    follow = f.nextOwner();
    return { kind: 'accepted', message: msg() };
  });
  const displaced = f.makeDispatcher();
  await expect(displaced.poll(f.signal)).rejects.toBeInstanceOf(LockLostError);
  expect(f.job()?.state).toBe('dispatching');
  expect(f.publication()).toMatchObject({ message_id: null });
  await expect(displaced.poll(f.signal)).rejects.toBeInstanceOf(LockLostError);
  f.gateway.history.mockResolvedValueOnce({ messages: [msg()], exhausted: true });
  await follow!.poll(f.signal);
  expect(f.job()?.state).toBe('delivered');
});

it('fences a purge transition during history even if publishing is restored before the response', async () => {
  const f = fixture();
  f.gateway.send.mockResolvedValueOnce({ kind: 'unknown' });
  f.gateway.history.mockImplementationOnce(async () => {
    const { hash, keyVersion } = f.tombstones.computeHash('person', FIXTURES.memberId);
    f.tombstones.writeEntry({
      hash,
      keyVersion,
      kind: 'person',
      status: 'completed',
      completedAt: base,
      createdAt: base,
      updatedAt: base,
      steps: [],
      counts: {},
    });
    return { messages: [msg()], exhausted: true };
  });
  await f.makeDispatcher().poll(f.signal);
  expect(f.job()?.state).toBe('dispatching');
  expect(f.publication()).toMatchObject({ message_id: null });
});

const pageSearch = (fetch: Parameters<typeof searchAnnouncement>[0]['fetch']) =>
  searchAnnouncement({ channel, bot, marker, createdAt: base, upper: base, fetch });
it.each([false, true])(
  'rejects malformed V2 button evidence (valid marker present=%s)',
  async (includeMarker) => {
    const validMarkerButton = {
      type: 2,
      style: 2,
      disabled: true,
      custom_id: marker,
      label: 'Official announcement',
    };

    const result = await pageSearch(async () => ({
      messages: [
        {
          ...msg(),
          embeds: [],
          flags: 32768,
          components: [
            {
              type: 17,
              components: [
                {
                  type: 1,
                  components: includeMarker ? [null, validMarkerButton] : [null],
                },
              ],
            },
          ],
        },
      ],
      exhausted: true,
    }));

    expect(result).toEqual({
      kind: 'uncertain',
      reason: 'unreadable-metadata',
    });
  },
);

it('ignores a well-formed unrelated V2 button', async () => {
  const result = await pageSearch(async () => ({
    messages: [
      {
        ...msg(),
        embeds: [],
        flags: 32768,
        components: [
          {
            type: 17,
            components: [
              {
                type: 1,
                components: [
                  {
                    type: 2,
                    style: 2,
                    disabled: true,
                    custom_id: 'unrelated',
                    label: 'Unrelated',
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
    exhausted: true,
  }));

  expect(result).toEqual({ kind: 'absent' });
});
it('cannot infer uniqueness at the ten page cap but can prove it on page ten', async () => {
  for (const exhaustion of [false, true]) {
    let seen = 0;
    const result = await pageSearch(async (before) => {
      if (seen > 0) expect(before).toBe(String(900000000000001000n - BigInt(seen - 1)));
      const id = String(900000000000001000n - BigInt(seen));
      return {
        messages: [msg(id, base - seen, seen++ === 0 ? marker : 'another')],
        exhausted: exhaustion && seen === 10,
      };
    });
    expect(result.kind).toBe(exhaustion ? 'found' : 'uncertain');
    expect(seen).toBe(10);
  }
});

it('includes the exact lower edge and ignores other authors, future messages, and near markers', async () => {
  const items = [
    msg('900000000000000110', base + 1),
    msg('900000000000000109', base, marker, FIXTURES.memberId),
    msg('900000000000000108', base, marker + '!'),
    msg('900000000000000107', base - 300000),
    msg('900000000000000106', base - 300001),
  ];
  await expect(
    pageSearch(async () => ({ messages: items, exhausted: false })),
  ).resolves.toMatchObject({ kind: 'found', messageId: items[3]!.id });
});

it.each([
  ['duplicate-marker', [msg('900000000000000110'), msg()]],
  ['unreadable-metadata', [{ ...msg(), embeds: null }]],
  ['unexpected-channel', [msg(undefined, base, marker, bot, '777777777777777777')]],
  ['invalid-page-order', [msg(), msg()]],
] as const)('parks search evidence with %s', async (reason, messages) => {
  await expect(pageSearch(async () => ({ messages, exhausted: true }))).resolves.toEqual({
    kind: 'uncertain',
    reason,
  });
});

it('parks history interruption even with an available attempt', async () => {
  const f = fixture();
  f.gateway.send.mockResolvedValueOnce({ kind: 'unknown' });
  f.gateway.history.mockRejectedValueOnce(Error('fixture rate-limit'));
  await f.makeDispatcher().poll(f.signal);
  expect(f.job()).toMatchObject({ state: 'needs_review', attempts: 1 });
  expect(JSON.parse(f.job()!.payload).parkedReason).toBe('history-unavailable');
});

it('serializes a waiting purge behind POST and preserves an aborted claim for recovery', async () => {
  const f = fixture();
  const abort = new AbortController();
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const response = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.gateway.send.mockImplementationOnce(async () => {
    enter();
    await response;
    return { kind: 'accepted', message: msg() };
  });
  const sending = f.makeDispatcher().poll(abort.signal);
  const purged = vi.fn(async () => {
    expect(f.job()?.state).toBe('dispatching');
    expect(f.publication()).toMatchObject({ message_id: null });
  });
  let queuedPurge: Promise<void> | undefined;
  try {
    await Promise.race([
      entered,
      sending.then(() => {
        throw new Error('Polling finished before entering the POST fixture');
      }),
    ]);
    queuedPurge = f.runPurge(purged);
    expect(purged).not.toHaveBeenCalled();
  } finally {
    abort.abort();
    release();
    const outcomes = await Promise.allSettled([sending, queuedPurge]);
    for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
  }
  expect(purged).toHaveBeenCalledOnce();
  expect(f.gateway.history).not.toHaveBeenCalled();
});

it('blocks publishing and claiming while a purge is unfinished', async () => {
  const f = fixture();
  const { hash, keyVersion } = f.tombstones.computeHash('person', FIXTURES.memberId);
  f.tombstones.writeEntry({
    hash,
    keyVersion,
    kind: 'person',
    status: 'in-progress',
    createdAt: base,
    updatedAt: base,
    steps: [],
    counts: {},
  });
  await f.makeDispatcher().poll(f.signal);
  expect(f.job()).toMatchObject({ state: 'pending', attempts: 0 });
  expect(f.gateway.send).not.toHaveBeenCalled();
});
it('includes the exact upper edge', async () => {
  const edge = msg('900000000000000109', base);
  await expect(
    pageSearch(async () => ({ messages: [edge], exhausted: true })),
  ).resolves.toMatchObject({ kind: 'found', messageId: edge.id, publishedAt: base });
});

it('excludes timestamps just beyond the frozen upper edge at input precision', async () => {
  const beyond = {
    ...msg('900000000000000110', base),
    timestamp: new Date(base).toISOString().replace('.000Z', '.0000000001Z'),
  };
  await expect(pageSearch(async () => ({ messages: [beyond], exhausted: true }))).resolves.toEqual({
    kind: 'absent',
  });
});

it.each([30_000.5, 45_000])(
  'schedules Retry-After %s at a safe rounded deadline',
  async (delay) => {
    const f = fixture();
    f.gateway.send.mockResolvedValueOnce({ kind: 'not-delivered', retryAfterMs: delay });
    await f.makeDispatcher().poll(f.signal);
    expect(f.job()).toMatchObject({ state: 'pending', next_attempt_at: base + Math.ceil(delay) });
  },
);

it('retains definitive rejection across an invalid deadline and permits a safe recheck', async () => {
  const f = fixture();
  f.gateway.send.mockResolvedValueOnce({ kind: 'not-delivered', retryAfterMs: Infinity });
  const worker = f.makeDispatcher();
  await worker.poll(f.signal);
  expect(f.job()).toMatchObject({ state: 'needs_review', attempts: 1 });
  expect(JSON.parse(f.job()!.payload)).toMatchObject({
    sendStarted: false,
    parkedReason: 'invalid-retry-after',
  });
  const actor = {
    userId: FIXTURES.ownerId,
    guildOwnerId: FIXTURES.ownerId,
    memberPresent: true,
    roleIds: [],
  };
  f.gateway.history.mockResolvedValueOnce({ messages: [], exhausted: true });
  await worker.disposition(actor, f.id, 'recheck', f.signal);
  expect(f.job()).toMatchObject({ state: 'pending', next_attempt_at: base + 30_000 });
});

it('does not complete an accepted response carrying an out-of-range snowflake', async () => {
  const f = fixture();
  f.gateway.send.mockResolvedValueOnce({ kind: 'accepted', message: msg('18446744073709551616') });
  f.gateway.history.mockResolvedValueOnce({ messages: [], exhausted: true });
  await f.makeDispatcher().poll(f.signal);
  expect(f.job()).toMatchObject({ state: 'needs_review', result_message_id: null });
  expect(f.publication()).toMatchObject({ message_id: null });
});

it('does not allow abandonment to erase an unsettled send', async () => {
  const f = fixture();
  f.gateway.send.mockResolvedValueOnce({ kind: 'unknown' });
  f.gateway.history.mockResolvedValueOnce({ messages: [], exhausted: true });
  const worker = f.makeDispatcher();
  await worker.poll(f.signal);
  await worker.disposition(
    { userId: FIXTURES.ownerId, guildOwnerId: FIXTURES.ownerId, memberPresent: true, roleIds: [] },
    f.id,
    'abandon',
    f.signal,
  );
  expect(f.job()?.state).toBe('needs_review');
  expect(JSON.parse(f.job()!.payload).sendStarted).toBe(true);
  expect(
    f.db
      .prepare("SELECT detail FROM audit_log WHERE action = 'announcement.disposition'")
      .pluck()
      .get(),
  ).toContain('abandon-refused-unresolved');
});

it.each([
  [false, 'dead'],
  [true, 'needs_review'],
  [undefined, 'needs_review'],
  ['false', 'needs_review'],
] as const)(
  'disposes an invalid reservation with standalone send proof %j as %s',
  async (sendStarted, state) => {
    const f = fixture();
    f.db
      .prepare("UPDATE outbox_jobs SET state = 'needs_review', payload = ?")
      .run(JSON.stringify({ sendStarted }));
    const actor = {
      userId: FIXTURES.ownerId,
      guildOwnerId: FIXTURES.ownerId,
      memberPresent: true,
      roleIds: [],
    };
    await f.makeDispatcher().disposition(actor, f.id, 'abandon', f.signal);
    expect(f.job()?.state).toBe(state);
    expect(f.gateway.send).not.toHaveBeenCalled();
    expect(f.gateway.history).not.toHaveBeenCalled();
    expect(
      f.db
        .prepare("SELECT detail FROM audit_log WHERE action = 'announcement.disposition'")
        .pluck()
        .get(),
    ).toContain(state === 'dead' ? 'abandon' : 'abandon-refused-unresolved');
  },
);

it.each([false, true, undefined, 'false'] as const)(
  'preserves only explicit no-send evidence when parking an invalid dispatching reservation (%j)',
  async (sendStarted) => {
    const f = fixture();
    f.db
      .prepare("UPDATE outbox_jobs SET state = 'dispatching', attempts = 1, payload = ?")
      .run(JSON.stringify({ sendStarted }));
    const worker = f.makeDispatcher();
    await worker.poll(f.signal);
    expect(f.job()).toMatchObject({ state: 'needs_review', attempts: 1 });
    const parked = JSON.parse(f.job()!.payload);
    expect(parked.parkedReason).toBe('invalid-reservation');
    expect(parked.sendStarted).toBe(sendStarted === false ? false : undefined);
    expect(new OutboxRepository(f.db).countUnresolvedAnnouncementSends()).toBe(
      sendStarted === false ? 0 : 1,
    );

    const actor = {
      userId: FIXTURES.ownerId,
      guildOwnerId: FIXTURES.ownerId,
      memberPresent: true,
      roleIds: [],
    };
    await worker.disposition(actor, f.id, 'abandon', f.signal);
    expect(f.job()?.state).toBe(sendStarted === false ? 'dead' : 'needs_review');
    expect(f.gateway.send).not.toHaveBeenCalled();
    expect(f.gateway.history).not.toHaveBeenCalled();
  },
);

it('delivers a manually queued announcement without activating configured ping roles or mass mentions', async () => {
  const f = fixture();
  f.db.exec('DELETE FROM outbox_jobs; DELETE FROM publications');
  const owner = { id: FIXTURES.ownerId, tier: 'owner' as const };
  f.settings.set('announcements_channel_id', channel, owner);
  f.settings.set('announcement_collection_enabled', 'true', owner);
  f.settings.set('mentions_enabled', 'true', owner);
  f.settings.set('mention_live_ping_role_id', FIXTURES.roleId, owner);
  f.settings.set('mention_allowlist_role_ids', JSON.stringify([FIXTURES.roleId]), owner);
  const service = new ManualAnnouncements({
    db: f.db,
    audit: new AuditRepository(f.db),
    settings: f.settings,
    tombstones: f.tombstones,
    clock: { now: () => base },
    guildId: FIXTURES.guildId,
    verifyOwnership: () => f.lock.verifyOwnership(),
    runExclusive: (work) => f.runPurge(work),
  });
  const id = '999999999999999998';
  const expected = 'announce:manual:' + id;
  await service.enqueue(
    owner,
    id,
    ('Hello @everyone @here <@&' + FIXTURES.roleId + '>').padEnd(2000, 'x'),
  );
  f.gateway.send.mockImplementationOnce(async (_target, body) => {
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.content).toBeUndefined();
    expect(body.embeds).toBeUndefined();
    expect(body.flags).toBe(32768);
    const components = body.components as Array<{
      components: Array<{ content?: string; components?: Array<{ custom_id: string }> }>;
    }>;
    const children = components[0]!.components;
    expect(children[2]!.content).not.toMatch(/@(everyone|here)/i);
    expect(children[2]!.content).toHaveLength(2000);
    expect(children[5]!.components?.[0]?.custom_id).toBe(expected);
    return {
      kind: 'accepted',
      message: {
        ...msg(undefined, base, expected),
        embeds: [],
        flags: 32768,
        components: components.map((container) => ({
          ...container,
          type: 17,
          id: 1,
          components: container.components.map((child, i) => ({ ...child, id: i + 2 })),
        })),
      },
    };
  });
  await f.makeDispatcher().poll(f.signal);
  expect(f.publication()).toMatchObject({ message_id: msg().id });
});

it.each([true, false])(
  'pings only a selected role on the owner allowlist (allowed=%s)',
  async (allows) => {
    const f = fixture();
    const owner = { id: FIXTURES.ownerId, tier: 'owner' as const };
    f.settings.set('mentions_enabled', 'true', owner);
    f.settings.set('mention_live_ping_role_id', FIXTURES.roleId, owner);
    f.settings.set(
      'mention_allowlist_role_ids',
      JSON.stringify(allows ? [FIXTURES.roleId] : []),
      owner,
    );
    f.gateway.send.mockImplementationOnce(async (_target, body) => {
      expect(body.allowed_mentions).toEqual(
        allows ? { parse: [], roles: [FIXTURES.roleId] } : { parse: [] },
      );
      expect(body.content).toBe(allows ? '<@&' + FIXTURES.roleId + '>' : undefined);
      return { kind: 'accepted', message: msg() };
    });
    await f.makeDispatcher().poll(f.signal);
    expect(f.job()?.state).toBe('delivered');
  },
);
