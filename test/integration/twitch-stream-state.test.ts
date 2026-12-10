import { join } from 'node:path';
import {
  RESTORE_MARKER_FILENAME,
  TOMBSTONE_FILENAME,
  type TombstoneStore,
} from '../../src/core/tombstones.js';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsService } from '../../src/config/settings-service.js';
import { InstanceLock } from '../../src/core/instance-lock.js';
import { AuditRepository } from '../../src/db/repositories/audit-repository.js';
import { DashboardStateRepository } from '../../src/db/repositories/dashboard-state-repository.js';
import { OutboxRepository } from '../../src/db/repositories/outbox-repository.js';
import { SettingsRepository } from '../../src/db/repositories/settings-repository.js';
import { DashboardDispatcher } from '../../src/modules/dashboard/dispatcher.js';
import { DashboardLifecycle } from '../../src/modules/dashboard/lifecycle.js';
import type { SimulatedEventSubProvider } from '../../src/twitch/eventsub.js';
import { HelixClient, type SimulatedHelixProvider } from '../../src/twitch/helix.js';
import { createSimulatedStreamSession } from '../../src/twitch/stream-session.js';
import { TwitchStreamState } from '../../src/twitch/stream-state.js';
import { FakeDashboardGateway } from '../fakes/dashboard-gateway.js';
import { createTestDb, FIXTURES, makeTestTombstones, testLogger } from '../helpers.js';

const epoch = Date.UTC(2026, 11, 7, 17);
const broadcaster = '170001';
const oldStart = epoch - 120_000;
const signal = () => new AbortController().signal;
const owner = { id: FIXTURES.ownerId, tier: 'owner' as const };
const moderator = { id: FIXTURES.moderatorId, tier: 'moderator' as const };
const iso = (ms: number) => new Date(ms).toISOString();

type Kind = 'stream.online' | 'stream.offline' | 'channel.update';
function event(type: Kind, id: string, at: number, details: object = {}, subject = broadcaster) {
  const version = type === 'channel.update' ? '2' : '1';
  return {
    metadata: {
      message_type: 'notification',
      message_id: id,
      message_timestamp: iso(at),
      subscription_type: type,
      subscription_version: version,
    },
    payload: {
      subscription: { type, version },
      event: { broadcaster_user_id: subject, ...details },
    },
  };
}
const online = (id: string, streamId: string, started = oldStart, at = epoch) =>
  event('stream.online', id, at, { id: streamId, started_at: iso(started) });
const offline = (id: string, at = epoch) => event('stream.offline', id, at);
const update = (id: string, title: string, at: number) =>
  event('channel.update', id, at, { title, category_id: '30', category_name: 'Fixture category' });
const live = (id = 'stream-1', start = oldStart, title = 'Fixture broadcast') => ({
  data: [
    {
      id,
      user_id: broadcaster,
      type: 'live',
      title,
      started_at: iso(start),
      game_id: '30',
      game_name: 'Fixture category',
    },
  ],
});
const archive = (id: string, start: number, duration = '1m40s') => ({
  stream_id: id,
  user_id: broadcaster,
  type: 'archive',
  created_at: iso(start),
  duration,
  title: 'Recovered archive',
});

const close: Array<() => void> = [];
afterEach(() => {
  for (const dispose of close.splice(0).reverse()) dispose();
});

function fixture() {
  const db = createTestDb();
  close.push(() => db.close());
  const settings = new SettingsService(
    db,
    new SettingsRepository(db),
    new AuditRepository(db),
    testLogger,
  );
  settings.set('live_announce_enabled', 'true', owner);
  settings.set('announcements_channel_id', FIXTURES.channelId, owner);
  const clock = { now: vi.fn(() => epoch) };
  const permitted = vi.fn(() => true);
  const outbox = new OutboxRepository(db);
  const token = 'x'.repeat(59);
  const access = vi
    .fn<(reason: 'periodic' | 'reconnect', cancel: AbortSignal) => Promise<string | undefined>>()
    .mockResolvedValue(token);
  let unexpectedArchives = 0;
  close.push(() => expect(unexpectedArchives).toBe(0));
  const provider = {
    simulated: true as const,
    getStreams: vi
      .fn<SimulatedHelixProvider['getStreams']>()
      .mockRejectedValue(new Error('Unexpected simulated stream lookup')),
    getVideos: vi.fn<SimulatedHelixProvider['getVideos']>().mockImplementation(async () => {
      unexpectedArchives += 1;
      throw new Error('Unexpected simulated archive lookup');
    }),
  };
  const helix = new HelixClient(
    broadcaster,
    provider,
    (cancel) => access('periodic', cancel),
    permitted,
  );
  const base = { db, settings, clock, permitted, outbox, guildId: FIXTURES.guildId };
  const createState = (store?: TombstoneStore) =>
    new TwitchStreamState({
      ...base,
      helix,
      privacyGeneration: () => store?.privacyGeneration ?? 0,
      privacyBoundary: () => (store === undefined ? -Infinity : store.privacyBoundary),
      scrubProviderText: (value) => store?.scrubProviderText(value) ?? value,
    });
  const state = createState();
  const count = (
    table: 'streams' | 'processed_events' | 'stream_category_history' | 'publications',
  ) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
  const announcements = () =>
    db
      .prepare("SELECT idempotency_key, state, payload FROM outbox_jobs WHERE kind = 'announce'")
      .all();
  const stream = (id: string) =>
    db.prepare('SELECT * FROM streams WHERE twitch_stream_id = ?').get(id);
  return { ...base, state, createState, provider, token, access, count, announcements, stream };
}

describe('Slice 2 transactional stream receipts and intents', () => {
  it('deduplicates the same message and distinct IDs for a stream across a new session', async () => {
    const f = fixture();
    f.provider.getVideos.mockResolvedValueOnce({ data: [] });
    f.provider.getStreams.mockResolvedValue(live());
    const notification = online('e1', 'stream-1');
    await f.state.ingest(notification, signal());
    await f.state.ingest(notification, signal());
    const restarted = f.createState();
    await restarted.reconcile(signal());
    await restarted.ingest(online('e2', 'stream-1'), signal());
    expect(f.count('streams')).toBe(1);
    expect(f.count('processed_events')).toBe(2);
    expect(f.count('publications')).toBe(1);
    expect(f.provider.getStreams).toHaveBeenCalledTimes(2);
    expect(f.provider.getStreams.mock.calls[0]?.slice(0, 2)).toEqual([broadcaster, f.token]);
    expect(f.stream('stream-1')).toMatchObject({
      started_at: oldStart,
      ended_at: null,
      is_recovered: 0,
    });
    expect(
      f.db.prepare('SELECT message_id, thread_id, published_at FROM publications').get(),
    ).toEqual({ message_id: null, thread_id: null, published_at: null });
    expect(f.announcements()).toEqual([
      expect.objectContaining({
        idempotency_key: 'announce:stream:stream-1',
        state: 'pending',
        payload: expect.stringContaining('"recovered":false'),
      }),
    ]);
  });

  it('rolls back receipt, stream, category, reservation and new jobs if dashboard enqueue aborts', async () => {
    const f = fixture();
    f.provider.getStreams.mockResolvedValue(live());
    const prior = f.outbox.enqueueDashboardEdit(FIXTURES.guildId, 'fixture-before', epoch);
    f.db
      .exec(`CREATE TRIGGER fixture_reject_dashboard BEFORE INSERT ON outbox_jobs WHEN NEW.kind = 'dashboard-edit'
      BEGIN SELECT RAISE(ABORT, 'fixture dashboard insert'); END`);
    const incoming = online('rollback', 'stream-1');
    await expect(f.state.ingest(incoming, signal())).rejects.toThrow('fixture dashboard insert');
    for (const table of [
      'streams',
      'processed_events',
      'stream_category_history',
      'publications',
    ] as const)
      expect(f.count(table)).toBe(0);
    expect(f.announcements()).toEqual([]);
    expect(f.outbox.getPendingDashboardEdit()?.id).toBe(prior);
    expect(f.state.readLive()).toBeNull();
    f.db.exec('DROP TRIGGER fixture_reject_dashboard');
    await f.state.ingest(incoming, signal());
    expect(f.count('processed_events')).toBe(1);
    expect(f.announcements()).toHaveLength(1);
    expect(f.outbox.getPendingDashboardEdit()?.id).not.toBe(prior);
  });

  it('updates a live title and category in order without reopening or announcing again', async () => {
    const f = fixture();
    f.provider.getStreams.mockResolvedValue(live());
    await f.state.ingest(online('start', 'stream-1'), signal());
    f.clock.now.mockReturnValue(epoch + 10_000);
    await f.state.ingest(
      event('channel.update', 'latest', epoch + 9_000, {
        title: 'Latest title',
        category_id: '31',
        category_name: 'New category',
      }),
      signal(),
    );
    const job = f.outbox.getPendingDashboardEdit()?.id;
    await f.state.ingest(update('stale', 'Earlier title', epoch + 8_000), signal());
    await f.state.ingest(
      event(
        'channel.update',
        'foreign',
        epoch + 9_500,
        { title: 'Foreign', category_id: '', category_name: '' },
        'different-fixture',
      ),
      signal(),
    );
    expect(f.state.readLive()).toMatchObject({ title: 'Latest title', category: 'New category' });
    expect(f.count('stream_category_history')).toBe(2);
    expect(f.count('processed_events')).toBe(3);
    expect(f.announcements()).toHaveLength(1);
    expect(f.outbox.getPendingDashboardEdit()?.id).toBe(job);
  });

  it('rejects malformed snapshots or a permit lost mid-observation without writing a receipt', async () => {
    const f = fixture();
    f.provider.getStreams.mockResolvedValueOnce({ wrong: [] }).mockImplementationOnce(async () => {
      f.permitted.mockReturnValue(false);
      return live();
    });
    await expect(f.state.ingest(online('malformed', 'stream-1'), signal())).rejects.toThrow(
      'Invalid Helix',
    );
    await expect(f.state.ingest(online('permit-lost', 'stream-1'), signal())).rejects.toThrow(
      'invalidated',
    );
    expect(f.count('processed_events')).toBe(0);
    expect(f.count('streams')).toBe(0);
    expect(f.outbox.getPendingDashboardEdit()).toBeUndefined();
  });
});

describe('Slice 2 simulated Helix reconciliation', () => {
  it.each([undefined, 'false'] as const)(
    'uses the approved late policy (%s) without reannouncing',
    async (setting) => {
      const f = fixture();
      f.provider.getVideos.mockResolvedValueOnce({ data: [] });
      if (setting !== undefined) f.settings.set('late_announce_enabled', setting, owner);
      expect(() => f.settings.set('late_announce_enabled', 'invalid', moderator)).toThrow(
        'owner-only',
      );
      expect(() => f.settings.set('late_announce_enabled', 'invalid', owner)).toThrow();
      const rejected = f.db
        .prepare("SELECT detail FROM audit_log WHERE action = 'settings.write.rejected'")
        .pluck()
        .get();
      expect(JSON.parse(String(rejected))).toMatchObject({
        key: 'late_announce_enabled',
        policy: 'owner-only',
        actorTier: 'moderator',
      });
      expect(String(rejected)).not.toContain('invalid');
      f.provider.getStreams.mockResolvedValue(live());
      await f.state.reconcile(signal());
      expect(f.state.readLive()).toMatchObject({ startedAtUtcMs: oldStart, recovered: true });
      await f.state.reconcile(signal());
      await f.state.ingest(online('late-delivery', 'stream-1'), signal());
      if (setting === 'false') {
        expect(f.announcements()).toEqual([]);
        expect(f.count('publications')).toBe(0);
      } else {
        expect(f.announcements()).toEqual([
          expect.objectContaining({
            payload: expect.stringContaining('"label":"Live now (recovered)"'),
          }),
        ]);
        expect(f.count('publications')).toBe(1);
      }
    },
  );

  it('honors the master announcement setting for a newly recovered stream', async () => {
    const f = fixture();
    f.settings.set('live_announce_enabled', 'false', owner);
    f.settings.set('late_announce_enabled', 'true', owner);
    f.provider.getStreams.mockResolvedValue(live());
    await f.state.reconcile(signal());
    expect(f.state.readLive()).not.toBeNull();
    expect(f.announcements()).toEqual([]);
    expect(f.count('publications')).toBe(0);
  });

  it('does not close the surviving stream on an unattributed offline packet or reopen a closed ID', async () => {
    const f = fixture();
    f.provider.getStreams
      .mockResolvedValueOnce(live())
      .mockResolvedValueOnce(live('stream-2', epoch - 10_000))
      .mockResolvedValueOnce(live('stream-2', epoch - 10_000));
    f.provider.getVideos.mockResolvedValue({ data: [archive('stream-1', oldStart)] });
    await f.state.ingest(online('start1', 'stream-1'), signal());
    await f.state.ingest(online('start2', 'stream-2', epoch - 10_000), signal());
    await f.state.ingest(offline('unattributed-offline'), signal());
    await f.state.ingest(online('stale-online', 'stream-1'), signal());
    expect(f.stream('stream-1')).toMatchObject({ ended_at: oldStart + 100_000, is_recovered: 1 });
    expect(f.stream('stream-2')).toMatchObject({ ended_at: null, is_recovered: 0 });
    expect(f.state.readLive()?.startedAtUtcMs).toBe(epoch - 10_000);
    expect(f.provider.getStreams).toHaveBeenCalledTimes(3);
    expect(f.announcements()).toHaveLength(2);
  });

  it('removes live projection without inventing an end, then repairs the exact archive and a fully missed stream', async () => {
    const f = fixture();
    f.provider.getVideos.mockResolvedValueOnce({ data: [] });
    f.provider.getStreams.mockResolvedValueOnce(live()).mockResolvedValue({ data: [] });
    await f.state.ingest(online('start', 'stream-1'), signal());
    await f.state.ingest(offline('missed-end'), signal());
    expect(f.state.readLive()).toBeNull();
    expect(f.stream('stream-1')).toMatchObject({ ended_at: null });
    f.clock.now.mockReturnValue(epoch + 180_000);
    f.provider.getVideos.mockResolvedValue({
      data: [
        archive('stream-1', oldStart),
        archive('fully-missed', epoch + 10_000, '45s'),
        archive('old-unrelated', epoch - 600_000),
      ],
    });
    const restarted = f.createState();
    await restarted.reconcile(signal());
    expect(f.stream('stream-1')).toMatchObject({ ended_at: oldStart + 100_000, is_recovered: 1 });
    expect(f.stream('fully-missed')).toBeUndefined();
    await restarted.ingest(
      online('corroborates-archive', 'fully-missed', epoch + 10_000, epoch + 10_000),
      signal(),
    );
    expect(f.stream('fully-missed')).toMatchObject({
      started_at: epoch + 10_000,
      ended_at: epoch + 55_000,
      is_recovered: 1,
      vod_url: null,
    });
    expect(f.stream('old-unrelated')).toBeUndefined();
    expect(f.announcements()).toHaveLength(1);
  });

  it('keeps an unconfirmed online delivery unconsumed without inventing liveness', async () => {
    const f = fixture();
    f.provider.getVideos.mockResolvedValueOnce({ data: [] });
    f.provider.getStreams.mockResolvedValue({ data: [] });
    await f.state.ingest(offline('end-first'), signal());
    await f.state.ingest(online('old-start', 'stream-1'), signal());
    expect(f.count('processed_events')).toBe(1);
    expect(f.count('streams')).toBe(0);
    expect(f.announcements()).toEqual([]);
  });

  it.each([false, true])(
    'retries lagging Helix evidence without disconnect (mismatch=%s)',
    async (mismatch) => {
      const f = fixture();
      f.provider.getStreams
        .mockResolvedValueOnce(mismatch ? live('other-fixture') : { data: [] })
        .mockResolvedValueOnce(live());
      const first = online('online-a', 'stream-1');
      await f.state.ingest(first, signal());
      await f.state.ingest(first, signal());
      await f.state.ingest(online('online-b', 'stream-1'), signal());
      expect(f.count('processed_events')).toBe(0);
      expect(f.announcements()).toEqual([]);
      expect(f.provider.getStreams).toHaveBeenCalledOnce();
      f.clock.now.mockReturnValue(epoch + 2_000);
      await f.state.poll(signal());
      await f.state.ingest(first, signal());
      await f.state.ingest(online('online-b', 'stream-1'), signal());
      expect(f.count('processed_events')).toBe(2);
      expect(f.stream('stream-1')).toMatchObject({ started_at: oldStart, is_recovered: 0 });
      expect(f.announcements()).toHaveLength(1);
      expect(f.provider.getStreams).toHaveBeenCalledTimes(2);
    },
  );

  it('expires online retry work without consuming the delivery', async () => {
    const f = fixture();
    f.provider.getStreams.mockResolvedValueOnce({ data: [] });
    await f.state.ingest(online('unconfirmed', 'stream-1'), signal());
    f.clock.now.mockReturnValue(epoch + 30_000);
    await f.state.poll(signal());
    expect(f.provider.getStreams).toHaveBeenCalledOnce();
    expect(f.count('processed_events')).toBe(0);
    expect(f.announcements()).toEqual([]);
  });

  it('rejects a conflicting archive creation time and closes only with agreeing start evidence', async () => {
    const f = fixture();
    f.provider.getStreams.mockResolvedValueOnce(live()).mockResolvedValue({ data: [] });
    await f.state.ingest(online('observed-start', 'stream-1'), signal());
    f.provider.getVideos.mockResolvedValueOnce({ data: [archive('stream-1', oldStart + 500)] });
    await f.state.ingest(offline('unconfirmed-end'), signal());
    expect(f.stream('stream-1')).toMatchObject({
      started_at: oldStart,
      ended_at: null,
      is_recovered: 0,
    });
    expect(f.state.readLive()).toBeNull();
    f.provider.getVideos.mockResolvedValueOnce({ data: [archive('stream-1', oldStart)] });
    await f.state.reconcile(signal());
    expect(f.stream('stream-1')).toMatchObject({
      started_at: oldStart,
      ended_at: oldStart + 100_000,
      is_recovered: 1,
    });
  });

  it('retains the archive floor across empty batches and unrelated receipts', async () => {
    const f = fixture();
    f.provider.getVideos.mockResolvedValueOnce({ data: [] });
    f.provider.getStreams.mockResolvedValue({ data: [] });
    await f.state.reconcile(signal());
    f.clock.now.mockReturnValue(epoch + 31_000);
    await f.state.reconcile(signal());
    await f.state.ingest(
      update('unrelated-while-offline', 'Offline title', epoch + 30_000),
      signal(),
    );
    f.clock.now.mockReturnValue(epoch + 61_000);
    f.provider.getVideos.mockResolvedValue({
      data: [archive('delayed', epoch + 5_000), archive('predates-floor', epoch - 1)],
    });
    await f.state.poll(signal());
    expect(f.stream('delayed')).toBeUndefined();
    f.clock.now.mockReturnValue(epoch + 110_000);
    await f.state.ingest(
      online('delayed-corroborated', 'delayed', epoch + 5_000, epoch + 5_000),
      signal(),
    );
    await f.state.ingest(online('unrelated-old', 'predates-floor', epoch - 1, epoch), signal());
    expect(f.stream('delayed')).toMatchObject({
      started_at: epoch + 5_000,
      ended_at: epoch + 105_000,
      is_recovered: 1,
    });
    expect(f.stream('predates-floor')).toBeUndefined();
    expect(f.announcements()).toEqual([]);
    await f.state.reconcile(signal());
    expect(f.count('streams')).toBe(1);
  });

  it('does not reconstruct a lost empty-snapshot floor from unrelated receipts after restart', async () => {
    const f = fixture();
    f.provider.getStreams.mockResolvedValue({ data: [] });
    await f.state.reconcile(signal());
    f.clock.now.mockReturnValue(epoch + 5000);
    await f.state.ingest(update('unrelated-receipt', 'Offline title', epoch + 4000), signal());
    await f.createState().reconcile(signal());
    expect(f.provider.getVideos).not.toHaveBeenCalled();
    expect(f.count('streams')).toBe(0);
  });

  it('orders same-millisecond channel updates at nanosecond precision without changing stored units', async () => {
    const f = fixture();
    f.provider.getStreams.mockResolvedValue(live());
    await f.state.ingest(online('start-sub-ms', 'stream-1'), signal());
    f.clock.now.mockReturnValue(epoch + 2_000);
    const updateAt = (id: string, title: string, fraction: string) => {
      const received = update(id, title, epoch + 1000);
      received.metadata.message_timestamp = iso(epoch + 1000).replace('.000Z', fraction);
      return received;
    };
    await f.state.ingest(updateAt('early-sub-ms', 'First', '.000100000Z'), signal());
    await f.state.ingest(updateAt('later-sub-ms', 'Second', '.000900000Z'), signal());
    await f.state.ingest(updateAt('old-sub-ms', 'Stale', '.000500000Z'), signal());
    expect(f.state.readLive()?.title).toBe('Second');
    expect(
      f.db.prepare('SELECT max(observed_at_utc) FROM stream_category_history').pluck().get(),
    ).toBe(epoch + 1000);
    expect(f.count('processed_events')).toBe(4);
  });

  it('preserves the stored metadata when prior sub-millisecond order is unknown after restart', async () => {
    const f = fixture();
    f.provider.getVideos.mockResolvedValueOnce({ data: [] });
    f.provider.getStreams.mockResolvedValue(live());
    await f.state.ingest(online('start-restart-order', 'stream-1'), signal());
    f.clock.now.mockReturnValue(epoch + 1000);
    const committed = update('before-restart', 'Stored title', epoch + 1000);
    committed.metadata.message_timestamp = iso(epoch + 1000).replace('.000Z', '.000500000Z');
    await f.state.ingest(committed, signal());
    const restarted = f.createState();
    await restarted.reconcile(signal());
    const ambiguous = update('after-restart', 'Ambiguous title', epoch + 1000);
    ambiguous.metadata.message_timestamp = iso(epoch + 1000).replace('.000Z', '.000900000Z');
    await restarted.ingest(ambiguous, signal());
    expect(restarted.readLive()?.title).toBe('Stored title');
    f.clock.now.mockReturnValue(epoch + 2000);
    await restarted.ingest(update('later-ms', 'Newer title', epoch + 2000), signal());
    expect(restarted.readLive()?.title).toBe('Newer title');
  });

  it('lets a new reconciliation proceed when an old session aborts a stalled lookup', async () => {
    const f = fixture();
    const gate = held<unknown>();
    const old = new AbortController();
    f.provider.getStreams
      .mockImplementationOnce(() => gate.work())
      .mockResolvedValueOnce(live('stream-2'));
    const stale = f.state.reconcile(old.signal);
    const refused = expect(stale).rejects.toThrow('canceled');
    await gate.entered;
    old.abort();
    await refused;
    await f.state.reconcile(signal());
    gate.release(live('stream-1'));
    expect(f.stream('stream-1')).toBeUndefined();
    expect(f.stream('stream-2')).toMatchObject({ ended_at: null, is_recovered: 1 });
    expect(f.announcements()).toHaveLength(1);
  });

  it('rejects a stale lookup racing a newer committed event', async () => {
    const f = fixture();
    f.provider.getVideos.mockResolvedValueOnce({ data: [] });
    f.provider.getStreams.mockResolvedValueOnce(live());
    await f.state.ingest(online('start', 'stream-1'), signal());
    const gate = held<unknown>();
    f.provider.getStreams.mockImplementationOnce(() => gate.work());
    const stale = f.state.reconcile(signal());
    const rejected = expect(stale).rejects.toThrow('became stale');
    await gate.entered;
    f.clock.now.mockReturnValue(epoch + 2000);
    await f.state.ingest(update('recent', 'Newer event', epoch + 1000), signal());
    gate.release(live('stream-1', oldStart, 'Stale Helix response'));
    await rejected;
    expect(f.state.readLive()?.title).toBe('Newer event');
    expect(f.announcements()).toHaveLength(1);
  });
});

function held<T>() {
  let entered!: () => void;
  let release!: (value: T) => void;
  const called = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const provider = new Promise<T>((resolve) => {
    release = resolve;
  });
  return {
    entered: called,
    release,
    work: () => {
      entered();
      return provider;
    },
  };
}

function expectSubscriptions(...sessionIds: string[]) {
  const expected = sessionIds.flatMap((id) => [
    [id, 'stream.online', '1'],
    [id, 'stream.offline', '1'],
    [id, 'channel.update', '2'],
  ]);
  let observed = 0;
  const subscribe = vi.fn<SimulatedEventSubProvider['subscribe']>(async (request) => {
    const call = [request.sessionId, request.type, request.version];
    if (
      request.broadcasterId !== broadcaster ||
      JSON.stringify(call) !== JSON.stringify(expected[observed])
    )
      throw new Error('Unexpected simulated EventSub subscription');
    observed += 1;
  });
  return {
    subscribe,
    assertComplete: () => {
      expect(observed).toBe(expected.length);
      expect(subscribe).toHaveBeenCalledTimes(expected.length);
    },
  };
}

it('crosses the real simulated transport barrier and edits the same dashboard with the latest projection', async () => {
  const f = fixture();
  f.provider.getVideos.mockResolvedValueOnce({ data: [] });
  type Handlers = Parameters<SimulatedEventSubProvider['open']>[1];
  const sockets: Handlers[] = [];
  const subscriptions = expectSubscriptions('session-1', 'session-2');
  const eventSubProvider = {
    simulated: true as const,
    open: vi.fn((_url: string, handlers: Handlers) => {
      sockets.push(handlers);
      return { close: vi.fn() };
    }),
    subscribe: subscriptions.subscribe,
  };
  const { store: tombstones, dir } = makeTestTombstones(f.clock);
  close.push(() => rmSync(dir, { recursive: true, force: true }));
  const session = createSimulatedStreamSession({
    ...f,
    tombstones,
    broadcasterId: broadcaster,
    eventSubProvider,
    helixProvider: f.provider,
  });
  const welcome = (id: string) => ({
    metadata: { message_type: 'session_welcome', message_id: id },
    payload: { session: { id, keepalive_timeout_seconds: 30 } },
  });
  const lock = new InstanceLock(f.db, 60, testLogger);
  expect(lock.acquire()).toBe(true);
  const fake = new FakeDashboardGateway('999999999999999999');
  fake.discordShapedResponses = true;
  const ds = new DashboardStateRepository(f.db);
  const lifecycle = new DashboardLifecycle({
    gateway: fake,
    dashboardState: ds,
    audit: new AuditRepository(f.db),
    settings: f.settings,
    schedule: { getTimezone: () => 'UTC', listUpcoming: () => [] },
    live: session.readLive,
    lock,
    clock: f.clock,
    logger: testLogger,
    guildId: FIXTURES.guildId,
    outbox: f.outbox,
    tombstones,
  });
  const dispatcher = new DashboardDispatcher({
    lifecycle,
    outbox: f.outbox,
    audit: new AuditRepository(f.db),
    lock,
    clock: f.clock,
    logger: testLogger,
    tombstones,
    onOwnershipLost() {
      throw new Error('Fixture lock should stay held');
    },
  });
  f.settings.set('dashboard_channel_id', FIXTURES.channelId, owner);
  dispatcher.start();
  dispatcher.markReady();
  f.outbox.enqueueDashboardEdit(FIXTURES.guildId, 'fixture-initial', epoch);
  await dispatcher.poll();
  const messageId = ds.get(FIXTURES.guildId)?.message_id;
  expect(messageId).toBeDefined();

  const startup = held<unknown>();
  f.provider.getStreams.mockImplementationOnce(() => startup.work());
  await session.eventSub.start();
  const initial = sockets[0]!;
  const barrier = initial.message(welcome('session-1'));
  await startup.entered;
  f.clock.now.mockReturnValue(epoch + 2000);
  const queued = initial.message(update('queued', 'Latest title', epoch + 1500));
  expect(session.readLive()).toBeNull();
  expect(f.count('streams')).toBe(0);
  expect(f.count('processed_events')).toBe(0);
  startup.release(live());
  await Promise.all([barrier, queued]);
  expect(f.count('processed_events')).toBe(1);
  expect(session.readLive()?.title).toBe('Latest title');
  // Apply a later metadata event before dispatch. Only one pending edit exists.
  f.clock.now.mockReturnValue(epoch + 3000);
  await initial.message(update('newest', 'Final title', epoch + 3000));
  expect(session.readLive()).toMatchObject({ title: 'Final title', recovered: true });
  expect(
    f.db
      .prepare(
        "SELECT count(*) FROM outbox_jobs WHERE kind = 'dashboard-edit' AND state = 'pending'",
      )
      .pluck()
      .get(),
  ).toBe(1);
  await dispatcher.poll();
  expect(fake.callsOf('send')).toHaveLength(1);
  expect(fake.callsOf('edit')).toHaveLength(1);
  expect(JSON.stringify(fake.messagesIn(FIXTURES.channelId))).toContain('Final title');
  expect(JSON.stringify(fake.messagesIn(FIXTURES.channelId))).toContain('Start reported by Twitch');
  expect(ds.get(FIXTURES.guildId)?.message_id).toBe(messageId);

  const recovered = held<unknown>();
  f.provider.getStreams.mockImplementationOnce(() => recovered.work());
  const realFetch = fake.fetchMessage.bind(fake);
  const delayedFetch = held<void>();
  vi.spyOn(fake, 'fetchMessage').mockImplementationOnce(async (channel, id) => {
    await delayedFetch.work();
    return realFetch(channel, id);
  });
  f.clock.now.mockReturnValue(epoch + 3500);
  await initial.message(update('before-disconnect', 'Stale title', epoch + 3500));
  const patches = vi.spyOn(fake, 'editMessage');
  const pendingDispatch = dispatcher.poll();
  await delayedFetch.entered;
  await initial.close();
  delayedFetch.release(undefined);
  await pendingDispatch;
  await dispatcher.poll();
  expect(patches.mock.calls.length).toBeGreaterThan(0);
  for (const [, , payload] of patches.mock.calls) {
    expect(JSON.stringify(payload)).not.toMatch(/Stale title|LIVE NOW/);
  }
  patches.mockRestore();
  expect(JSON.stringify(fake.messagesIn(FIXTURES.channelId))).not.toContain('Stale title');
  expect(ds.get(FIXTURES.guildId)?.message_id).toBe(messageId);
  expect(session.readLive()).toBeNull();
  expect(fake.callsOf('edit')).toHaveLength(2);
  expect(JSON.stringify(fake.messagesIn(FIXTURES.channelId))).not.toContain('LIVE NOW');
  f.clock.now.mockReturnValue(epoch + 5000);
  await session.eventSub.poll();
  const newest = sockets[1]!;
  const reconnect = newest.message(welcome('session-2'));
  await recovered.entered;
  expect(session.readLive()).toBeNull();
  recovered.release(live('stream-1', oldStart, 'Final title'));
  await reconnect;
  expect(f.outbox.getPendingDashboardEdit()).toBeDefined();
  await dispatcher.poll();
  expect(fake.callsOf('edit')).toHaveLength(3);
  expect(JSON.stringify(fake.messagesIn(FIXTURES.channelId))).toContain('Final title');
  // Archive lookup and readback use provider/Discord-shaped fixtures.
  f.clock.now.mockReturnValue(epoch + 6000);
  await dispatcher.tick();
  expect(fake.callsOf('edit')).toHaveLength(3);
  f.provider.getStreams.mockResolvedValueOnce({ data: [] });
  f.provider.getVideos.mockResolvedValueOnce({ data: [archive('stream-1', oldStart)] });
  await newest.message(offline('final-offline', epoch + 6000));
  await dispatcher.poll();
  expect(session.readLive()).toBeNull();
  expect(fake.callsOf('edit')).toHaveLength(4);
  expect(JSON.stringify(fake.messagesIn(FIXTURES.channelId))).not.toContain('LIVE NOW');
  expect(ds.get(FIXTURES.guildId)?.message_id).toBe(messageId);
  expect(f.announcements()).toHaveLength(1);
  expect(
    eventSubProvider.subscribe.mock.calls.map(([r]) => [r.sessionId, r.type, r.version]),
  ).toEqual(
    ['session-1', 'session-2'].flatMap((id) => [
      [id, 'stream.online', '1'],
      [id, 'stream.offline', '1'],
      [id, 'channel.update', '2'],
    ]),
  );
  f.clock.now.mockReturnValue(epoch + 8000);
  const activeStart = epoch + 7500;
  f.provider.getStreams.mockResolvedValueOnce(live('stream-2', activeStart, 'In-flight live'));
  await newest.message(online('in-flight-online', 'stream-2', activeStart, epoch + 8000));
  expect(session.readLive()?.title).toBe('In-flight live');
  let appliedWhileDisconnected = '';
  const sendEntered = held<void>();
  const realEdit = fake.editMessage.bind(fake);
  vi.spyOn(fake, 'editMessage').mockImplementationOnce(async (channel, id, payload) => {
    await sendEntered.work();
    const result = await realEdit(channel, id, payload);
    appliedWhileDisconnected = JSON.stringify(fake.messagesIn(channel));
    return result;
  });
  const writing = dispatcher.poll();
  await sendEntered.entered;
  await newest.close();
  sendEntered.release(undefined);
  await writing;
  expect(appliedWhileDisconnected).toContain('In-flight live');
  await dispatcher.poll();
  expect(JSON.stringify(fake.messagesIn(FIXTURES.channelId))).not.toContain('In-flight live');
  expect(ds.get(FIXTURES.guildId)?.message_id).toBe(messageId);
  await session.eventSub.stop();
});

it('uses the active EventSub poll to retry lag without reconnecting or duplicating publication', async () => {
  const f = fixture();
  f.provider.getStreams
    .mockResolvedValueOnce({ data: [] })
    .mockResolvedValueOnce({ data: [] })
    .mockResolvedValueOnce(live());
  type Handlers = Parameters<SimulatedEventSubProvider['open']>[1];
  let handlers!: Handlers;
  const subscriptions = expectSubscriptions('lag-session');
  const eventSubProvider = {
    simulated: true as const,
    open: vi.fn((_url: string, callbacks: Handlers) => {
      handlers = callbacks;
      return { close: vi.fn() };
    }),
    subscribe: subscriptions.subscribe,
  };
  const { store: tombstones, dir } = makeTestTombstones(f.clock);
  close.push(() => rmSync(dir, { recursive: true, force: true }));
  const session = createSimulatedStreamSession({
    ...f,
    tombstones,
    broadcasterId: broadcaster,
    eventSubProvider,
    helixProvider: f.provider,
  });
  await session.eventSub.start();
  await handlers.message({
    metadata: { message_type: 'session_welcome', message_id: 'lag-session' },
    payload: { session: { id: 'lag-session', keepalive_timeout_seconds: 30 } },
  });
  const packet = online('lagged-online', 'stream-1');
  await handlers.message(packet);
  await handlers.message(packet);
  expect(f.count('processed_events')).toBe(0);
  expect(f.announcements()).toHaveLength(0);
  f.clock.now.mockReturnValue(epoch + 2000);
  await session.eventSub.poll();
  expect(session.readLive()?.title).toBe('Fixture broadcast');
  expect(f.count('processed_events')).toBe(1);
  expect(f.announcements()).toHaveLength(1);
  expect(eventSubProvider.open).toHaveBeenCalledOnce();
  subscriptions.assertComplete();
  await session.eventSub.stop();
});

it('invalidates an in-flight observation across a closed and reopened privacy gate', async () => {
  const f = fixture();
  const { store, dir } = makeTestTombstones(f.clock);
  close.push(() => rmSync(dir, { recursive: true, force: true }));
  const state = f.createState(store);
  const pending = held<unknown>();
  f.provider.getStreams.mockImplementationOnce(() => pending.work());
  const delivery = state.ingest(online('pre-purge', 'stream-1'), signal());
  await pending.entered;
  f.permitted.mockImplementation(() => store.canPublish());
  writeFileSync(join(dir, RESTORE_MARKER_FILENAME), '{}');
  await expect(state.reconcile(signal())).rejects.toThrow('blocked');
  store.clearRestoreMarker();
  f.clock.now.mockReturnValue(epoch + 1);
  pending.release(live());
  await delivery;
  await state.ingest(online('pre-purge', 'stream-1'), signal());
  expect(f.count('streams')).toBe(0);
  expect(f.count('processed_events')).toBe(0);
  expect(f.announcements()).toHaveLength(0);
});

it('holds metadata for an unconfirmed broadcast and revalidates a known unprojected ID', async () => {
  const f = fixture();
  f.provider.getStreams.mockResolvedValueOnce(live());
  await f.state.ingest(online('previous', 'stream-1'), signal());
  const started = epoch + 500;
  f.clock.now.mockReturnValue(epoch + 1000);
  f.provider.getStreams.mockResolvedValueOnce(live());
  f.provider.getVideos.mockResolvedValueOnce({ data: [] });
  await f.state.ingest(online('new-online', 'stream-2', started, epoch + 1000), signal());
  await f.state.ingest(update('new-metadata', 'Next broadcast', epoch + 900), signal());
  expect(f.state.readLive()?.title).toBe('Fixture broadcast');
  expect(f.count('processed_events')).toBe(1);

  const reattached = f.createState();
  f.provider.getStreams.mockResolvedValueOnce(live());
  f.provider.getVideos.mockResolvedValueOnce({ data: [] });
  await reattached.ingest(
    online('replay-with-distinct-id', 'stream-1', oldStart, epoch + 1000),
    signal(),
  );
  expect(reattached.readLive()?.title).toBe('Fixture broadcast');
  expect(f.announcements()).toHaveLength(1);
});

it('uses current archive evidence during reconciliation before online retry expiry', async () => {
  const f = fixture();
  f.provider.getStreams.mockResolvedValue({ data: [] });
  await f.state.reconcile(signal());
  const started = epoch + 1;
  f.clock.now.mockReturnValue(epoch + 5000);
  await f.state.ingest(online('short-stream', 'short', started, epoch + 5000), signal());
  f.clock.now.mockReturnValue(epoch + 30000);
  f.provider.getVideos.mockResolvedValueOnce({ data: [archive('short', started, '6s')] });
  await f.state.reconcile(signal());
  expect(f.stream('short')).toMatchObject({ started_at: started, ended_at: started + 6000 });
  expect(f.count('processed_events')).toBe(1);
  expect(f.announcements()).toHaveLength(0);
});

it('does not accept an archive for a still-live ID with a conflicting start', async () => {
  const f = fixture();
  f.provider.getStreams.mockResolvedValue({ data: [] });
  await f.state.reconcile(signal());
  const started = epoch + 1;
  f.clock.now.mockReturnValue(epoch + 15000);
  f.provider.getVideos.mockResolvedValueOnce({ data: [archive('short', started, '6s')] });
  await f.state.reconcile(signal());
  f.provider.getStreams.mockResolvedValueOnce(live('short', epoch + 8000));
  f.provider.getVideos.mockResolvedValueOnce({ data: [archive('short', started, '6s')] });
  await f.state.ingest(online('conflicting-online', 'short', started, epoch + 15000), signal());
  expect(f.stream('short')).toBeUndefined();
  expect(f.count('processed_events')).toBe(0);
});

it('discards cached archive and online evidence after a completed purge between observations', async () => {
  const f = fixture();
  const { store, dir } = makeTestTombstones(f.clock);
  close.push(() => rmSync(dir, { recursive: true, force: true }));
  const state = f.createState(store);
  f.permitted.mockImplementation(() => store.canPublish());
  f.provider.getStreams.mockResolvedValue({ data: [] });
  await state.reconcile(signal());
  const started = epoch + 1;
  f.clock.now.mockReturnValue(epoch + 2000);
  f.provider.getVideos.mockResolvedValueOnce({ data: [archive('cached', started, '6s')] });
  await state.reconcile(signal());
  await state.ingest(online('retry', 'waiting', started, epoch + 1000), signal());

  const { hash, keyVersion } = store.computeHash('person', FIXTURES.memberId);
  store.writeEntry({
    hash,
    kind: 'person',
    keyVersion,
    status: 'in-progress',
    steps: [],
    counts: {},
    createdAt: epoch + 3000,
    updatedAt: epoch + 3000,
  });
  expect(store.canPublish()).toBe(false);
  store.updateEntry(hash, { status: 'completed', completedAt: epoch + 4000 });
  expect(store.canPublish()).toBe(true);
  f.clock.now.mockReturnValue(epoch + 10_000);
  f.provider.getStreams.mockResolvedValueOnce(live('waiting', started));
  await state.poll(signal());
  await state.ingest(online('aged-archive', 'cached', started, epoch + 2000), signal());
  expect(f.provider.getStreams).toHaveBeenCalledTimes(3);
  expect(f.count('streams')).toBe(0);
  expect(f.count('processed_events')).toBe(0);
  expect(f.announcements()).toHaveLength(0);
});

it('withholds closure when cached and current archive evidence disagree', async () => {
  const f = fixture();
  f.provider.getStreams.mockResolvedValue({ data: [] });
  await f.state.reconcile(signal());
  const started = epoch + 1;
  f.clock.now.mockReturnValue(epoch + 15000);
  f.provider.getVideos.mockResolvedValueOnce({ data: [archive('candidate', started, '6s')] });
  await f.state.reconcile(signal());
  f.provider.getVideos.mockResolvedValueOnce({ data: [archive('candidate', started, '7s')] });
  await f.state.ingest(online('contradiction', 'candidate', started, epoch + 15000), signal());
  f.clock.now.mockReturnValue(epoch + 18000);
  f.provider.getVideos.mockResolvedValueOnce({ data: [] });
  await f.state.poll(signal());
  expect(f.stream('candidate')).toBeUndefined();
  expect(f.count('processed_events')).toBe(0);
});

it.each([false, true])(
  'sanitizes fresh provider text after a completed purge (reopen=%s)',
  async (restart) => {
    const f = fixture();
    const { store, dir, reopen } = makeTestTombstones(f.clock);
    close.push(() => rmSync(dir, { recursive: true, force: true }));
    const state = f.createState(store);
    f.provider.getStreams.mockResolvedValueOnce(live());
    await state.ingest(online('before-purge', 'stream-1'), signal());
    const { hash, keyVersion } = store.computeHash('person', FIXTURES.memberId);
    store.writeEntry({
      hash,
      keyVersion,
      kind: 'person',
      status: 'in-progress',
      createdAt: epoch + 10,
      updatedAt: epoch + 10,
      steps: [],
      counts: {},
    });
    store.updateEntry(hash, { status: 'completed', completedAt: epoch + 20 });
    const active = restart ? f.createState(reopen()) : state;
    f.clock.now.mockReturnValue(epoch + 500);
    const contaminated = `Digit run 9${FIXTURES.memberId}9`;
    f.provider.getStreams.mockResolvedValueOnce(live('stream-1', oldStart, contaminated));
    f.provider.getVideos.mockResolvedValueOnce({ data: [] });
    await active.reconcile(signal());
    expect(active.readLive()?.title).not.toContain(FIXTURES.memberId);
    expect(JSON.stringify(f.stream('stream-1'))).not.toContain(FIXTURES.memberId);
    await active.ingest(
      event('channel.update', 'metadata-after-purge', epoch + 500, {
        title: contaminated,
        category_name: contaminated,
        category_id: '30',
      }),
      signal(),
    );
    expect(f.count('processed_events')).toBe(2);
    expect(
      JSON.stringify(f.db.prepare('SELECT * FROM stream_category_history').all()),
    ).not.toContain(FIXTURES.memberId);
    expect(f.announcements()).toHaveLength(1);
  },
);

it.each([false, true])(
  'discovers a post-purge broadcast before the first later observation (reopen=%s)',
  async (restart) => {
    const f = fixture();
    const { store, dir, reopen } = makeTestTombstones(f.clock);
    close.push(() => rmSync(dir, { recursive: true, force: true }));
    const state = f.createState(store);
    const { hash, keyVersion } = store.computeHash('person', FIXTURES.memberId);
    store.writeEntry({
      hash,
      keyVersion,
      kind: 'person',
      status: 'in-progress',
      createdAt: epoch + 10,
      updatedAt: epoch + 10,
      steps: [],
      counts: {},
    });
    store.updateEntry(hash, { status: 'completed', completedAt: epoch + 20 });
    f.clock.now.mockReturnValue(epoch + 1000);
    f.provider.getStreams.mockResolvedValueOnce(live('post-purge', epoch + 50));
    f.provider.getVideos.mockResolvedValueOnce({ data: [] });
    const active = restart ? f.createState(reopen()) : state;
    await active.reconcile(signal());
    expect(active.readLive()).toMatchObject({ startedAtUtcMs: epoch + 50, recovered: true });
    expect(f.announcements()).toHaveLength(1);
  },
);

it('keeps newer live metadata and projection through expiration of an older pending event', async () => {
  const f = fixture();
  f.provider.getStreams.mockResolvedValue(live('newer', epoch - 40000));
  await f.state.ingest(online('newer-online', 'newer', epoch - 40000), signal());
  f.provider.getVideos.mockResolvedValueOnce({ data: [] });
  await f.state.ingest(online('late-older', 'older'), signal());
  f.clock.now.mockReturnValue(epoch + 500);
  await f.state.ingest(update('newer-title', 'Newer accurate title', epoch + 500), signal());
  expect(f.state.readLive()?.title).toBe('Newer accurate title');
  f.clock.now.mockReturnValue(epoch + 31000);
  await f.state.poll(signal());
  expect(f.state.readLive()?.title).toBe('Newer accurate title');
  expect(f.count('processed_events')).toBe(2);
  expect(f.announcements()).toHaveLength(1);
});

it('checks archives within a pending retry before the next periodic look and reserves no announcement', async () => {
  const f = fixture();
  f.provider.getStreams.mockResolvedValue({ data: [] });
  await f.state.reconcile(signal());
  const started = epoch + 10;
  f.clock.now.mockReturnValue(epoch + 3000);
  await f.state.ingest(online('short-retry', 'short-retry', started, epoch + 3000), signal());
  f.clock.now.mockReturnValue(epoch + 9000);
  f.provider.getVideos.mockResolvedValueOnce({ data: [archive('short-retry', started, '6s')] });
  await f.state.poll(signal());
  expect(f.stream('short-retry')).toMatchObject({ started_at: started, ended_at: started + 6000 });
  expect(f.count('processed_events')).toBe(1);
  expect(f.announcements()).toHaveLength(0);
});

it.each([
  { broadcasterId: '170002' },
  { sessionId: 'impostor-session' },
  { type: 'stream.offline' },
  { version: '2' },
] as const)(
  'strict subscription fixture rejects %j without accepting a partial set',
  async (override) => {
    const fixture = expectSubscriptions('strict-session');
    const request = {
      sessionId: 'strict-session',
      broadcasterId: broadcaster,
      type: 'stream.online',
      version: '1',
      userToken: 'fixture',
    } as const;
    await expect(fixture.subscribe({ ...request, ...override }, signal())).rejects.toThrow(
      'Unexpected simulated EventSub subscription',
    );
    expect(() => fixture.assertComplete()).toThrow();
  },
);

it('strict subscription fixture rejects duplicate requests', async () => {
  const fixture = expectSubscriptions('strict-session');
  const request = {
    sessionId: 'strict-session',
    broadcasterId: broadcaster,
    type: 'stream.online',
    version: '1',
    userToken: 'fixture',
  } as const;
  await fixture.subscribe(request, signal());
  await expect(fixture.subscribe(request, signal())).rejects.toThrow(
    'Unexpected simulated EventSub subscription',
  );
  expect(() => fixture.assertComplete()).toThrow();
});

it.each([undefined, -1, 1.5])(
  'blocks only Twitch history for unusable completion evidence (%s) and recovers after verified ledger reload',
  async (completion) => {
    const f = fixture();
    const { store, dir, reopen } = makeTestTombstones(f.clock);
    close.push(() => rmSync(dir, { recursive: true, force: true }));
    const { hash, keyVersion } = store.computeHash('person', FIXTURES.memberId);
    store.writeEntry({
      hash,
      keyVersion,
      kind: 'person',
      status: 'completed',
      createdAt: epoch,
      updatedAt: epoch + 900,
      completedAt: epoch + 20,
      steps: [],
      counts: {},
    });
    const file = join(dir, TOMBSTONE_FILENAME);
    const verified = readFileSync(file, 'utf8');
    const old = JSON.parse(verified) as { entries: Array<{ completedAt?: number }> };
    const row = old.entries[0]!;
    if (completion === undefined) delete row.completedAt;
    else row.completedAt = completion;
    writeFileSync(file, JSON.stringify(old));
    const legacy = reopen();
    expect(legacy.canPublish()).toBe(true);
    const state = f.createState(legacy);
    expect(state.historyDegraded).toBe(true);
    expect(state.readLive()).toBeNull();
    await expect(state.reconcile(signal())).rejects.toThrow('Twitch reconciliation blocked');
    expect(f.provider.getStreams).not.toHaveBeenCalled();
    expect(f.count('streams')).toBe(0);

    const eventSubProvider = {
      simulated: true as const,
      open: vi.fn(() => {
        throw new Error('Unexpected socket');
      }),
      subscribe: vi.fn(async () => {
        throw new Error('Unexpected subscription');
      }),
    };
    const session = createSimulatedStreamSession({
      ...f,
      broadcasterId: broadcaster,
      tombstones: legacy,
      helixProvider: f.provider,
      eventSubProvider,
    });
    await session.eventSub.start();
    expect(session.eventSub.state).toBe('credential-blocked');
    expect(f.access).not.toHaveBeenCalled();
    expect(eventSubProvider.open).not.toHaveBeenCalled();
    await session.eventSub.stop();

    writeFileSync(file, verified);
    const recovered = f.createState(reopen());
    f.clock.now.mockReturnValue(epoch + 1000);
    f.provider.getStreams.mockResolvedValueOnce(live('verified-new', epoch + 50));
    f.provider.getVideos.mockResolvedValueOnce({ data: [] });
    expect(recovered.historyDegraded).toBe(false);
    await recovered.reconcile(signal());
    expect(recovered.readLive()?.startedAtUtcMs).toBe(epoch + 50);
    expect(f.announcements()).toHaveLength(1);
  },
);

it('retains expired withdrawal work until the dashboard enqueue transaction commits', async () => {
  const f = fixture();
  f.provider.getStreams.mockResolvedValue(live());
  await f.state.ingest(online('confirmed', 'stream-1'), signal());
  f.clock.now.mockReturnValue(epoch + 1000);
  f.provider.getVideos.mockResolvedValueOnce({ data: [] });
  await f.state.ingest(online('pending-newer', 'stream-2', epoch + 500, epoch + 1000), signal());
  const initial = f.outbox.getPendingDashboardEdit()?.id;
  expect(initial).toBeDefined();
  f.db
    .exec(`CREATE TRIGGER fixture_expiry_failure BEFORE INSERT ON outbox_jobs WHEN NEW.kind = 'dashboard-edit'
    BEGIN SELECT RAISE(ABORT, 'fixture expiry enqueue'); END`);
  f.clock.now.mockReturnValue(epoch + 31000);
  await expect(f.state.poll(signal())).rejects.toThrow('fixture expiry enqueue');
  expect(f.state.readLive()?.title).toBe('Fixture broadcast');
  expect(f.outbox.getPendingDashboardEdit()?.id).toBe(initial);
  f.db.exec('DROP TRIGGER fixture_expiry_failure');
  await f.state.poll(signal());
  expect(f.state.readLive()).toBeNull();
  const withdrawal = f.outbox.getPendingDashboardEdit()?.id;
  expect(withdrawal).toBeGreaterThan(initial!);
  await f.state.poll(signal());
  expect(f.outbox.getPendingDashboardEdit()?.id).toBe(withdrawal);
  expect(f.count('processed_events')).toBe(1);
  expect(f.announcements()).toHaveLength(1);
});

describe('Issue #26 observed classification after transaction failure', () => {
  const rejectDashboardEnqueue = (f: ReturnType<typeof fixture>) =>
    f.db
      .exec(`CREATE TRIGGER fixture_reject_dashboard BEFORE INSERT ON outbox_jobs WHEN NEW.kind = 'dashboard-edit'
      BEGIN SELECT RAISE(ABORT, 'fixture dashboard insert'); END`);

  it.each(['false', 'true'] as const)(
    'preserves observed classification through reconnect after enqueue failure (late=%s)',
    async (late) => {
      const f = fixture();
      f.settings.set('late_announce_enabled', late, owner);
      f.provider.getStreams.mockResolvedValue(live());
      rejectDashboardEnqueue(f);
      const incoming = online('observed-then-failed', 'stream-1');
      await expect(f.state.ingest(incoming, signal())).rejects.toThrow('fixture dashboard insert');
      // Atomic rollback: no receipt, stream, category, reservation or job.
      for (const table of [
        'streams',
        'processed_events',
        'stream_category_history',
        'publications',
      ] as const)
        expect(f.count(table)).toBe(0);
      expect(f.announcements()).toEqual([]);
      expect(f.state.readLive()).toBeNull();
      f.db.exec('DROP TRIGGER fixture_reject_dashboard');
      // Same-process reconnect reconciliation reuses the preserved evidence.
      f.provider.getVideos.mockResolvedValueOnce({ data: [] });
      await f.state.reconcile(signal());
      expect(f.stream('stream-1')).toMatchObject({ started_at: oldStart, is_recovered: 0 });
      expect(f.count('publications')).toBe(1);
      expect(f.announcements()).toEqual([
        expect.objectContaining({
          idempotency_key: 'announce:stream:stream-1',
          payload: expect.stringContaining('"recovered":false'),
        }),
      ]);
      // Redelivery of the same event creates no duplicate reservation.
      await f.state.ingest(incoming, signal());
      expect(f.count('publications')).toBe(1);
      expect(f.announcements()).toHaveLength(1);
    },
  );

  it('retries the preserved evidence on poll without reconnecting', async () => {
    const f = fixture();
    f.settings.set('late_announce_enabled', 'false', owner);
    f.provider.getStreams.mockResolvedValue(live());
    rejectDashboardEnqueue(f);
    await expect(f.state.ingest(online('poll-retry', 'stream-1'), signal())).rejects.toThrow(
      'fixture dashboard insert',
    );
    f.db.exec('DROP TRIGGER fixture_reject_dashboard');
    f.clock.now.mockReturnValue(epoch + 2_000);
    await f.state.poll(signal());
    expect(f.stream('stream-1')).toMatchObject({ started_at: oldStart, is_recovered: 0 });
    expect(f.announcements()).toHaveLength(1);
    expect(f.announcements()[0]).toMatchObject({
      payload: expect.stringContaining('"recovered":false'),
    });
  });

  it('does not invent observed evidence after a process restart', async () => {
    const f = fixture();
    f.settings.set('late_announce_enabled', 'false', owner);
    f.provider.getStreams.mockResolvedValue(live());
    rejectDashboardEnqueue(f);
    await expect(f.state.ingest(online('before-restart', 'stream-1'), signal())).rejects.toThrow(
      'fixture dashboard insert',
    );
    f.db.exec('DROP TRIGGER fixture_reject_dashboard');
    const restarted = f.createState();
    f.provider.getVideos.mockResolvedValueOnce({ data: [] });
    await restarted.reconcile(signal());
    expect(f.stream('stream-1')).toMatchObject({ started_at: oldStart, is_recovered: 1 });
    expect(f.announcements()).toEqual([]);
  });

  it('expires preserved evidence at the bounded retry window', async () => {
    const f = fixture();
    f.settings.set('late_announce_enabled', 'false', owner);
    f.provider.getStreams.mockResolvedValue(live());
    rejectDashboardEnqueue(f);
    await expect(f.state.ingest(online('bounded', 'stream-1'), signal())).rejects.toThrow(
      'fixture dashboard insert',
    );
    f.db.exec('DROP TRIGGER fixture_reject_dashboard');
    f.clock.now.mockReturnValue(epoch + 30_000);
    f.provider.getVideos.mockResolvedValueOnce({ data: [] });
    await f.state.reconcile(signal());
    expect(f.stream('stream-1')).toMatchObject({ started_at: oldStart, is_recovered: 1 });
    expect(f.announcements()).toEqual([]);
  });

  it('does not extend the original deadline when a retry fails again', async () => {
    const f = fixture();
    f.settings.set('late_announce_enabled', 'false', owner);
    f.provider.getStreams.mockResolvedValue(live());
    rejectDashboardEnqueue(f);
    await expect(f.state.ingest(online('no-extension', 'stream-1'), signal())).rejects.toThrow(
      'fixture dashboard insert',
    );
    // A second failure inside the original window must not move the deadline.
    f.clock.now.mockReturnValue(epoch + 20_000);
    await expect(f.state.poll(signal())).rejects.toThrow('fixture dashboard insert');
    expect(f.count('streams')).toBe(0);
    expect(f.announcements()).toEqual([]);
    f.db.exec('DROP TRIGGER fixture_reject_dashboard');
    // Beyond the original 30s deadline the evidence is expired, even though
    // the retry failed only 10s ago.
    f.clock.now.mockReturnValue(epoch + 30_001);
    f.provider.getVideos.mockResolvedValueOnce({ data: [] });
    await f.state.reconcile(signal());
    expect(f.stream('stream-1')).toMatchObject({ started_at: oldStart, is_recovered: 1 });
    expect(f.announcements()).toEqual([]);
  });
});
