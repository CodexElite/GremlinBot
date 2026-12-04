import { describe, expect, it, vi } from 'vitest';
import {
  EventSubClient,
  EventSubRateLimited,
  type SimulatedEventSubProvider,
} from '../../src/twitch/eventsub.js';

type Handlers = Parameters<SimulatedEventSubProvider['open']>[1];
const token = 'x'.repeat(59);
const directed = 'wss://eventsub.wss.twitch.tv/ws?reconnect=fixture';
function message(type: string, id: string, session?: object) {
  return {
    metadata: { message_type: type, message_id: id },
    payload: session === undefined ? {} : { session },
  };
}
const welcome = (id: string) =>
  message('session_welcome', `welcome-${id}`, {
    id,
    keepalive_timeout_seconds: 20,
    reconnect_url: null,
  });
const reconnect = (url = directed) =>
  message('session_reconnect', 'redirect-fixture', {
    id: 'old',
    keepalive_timeout_seconds: null,
    reconnect_url: url,
  });

function fixture(onActivePoll?: (signal: AbortSignal) => Promise<void>) {
  const clock = { now: vi.fn(() => 1000) };
  const sockets = new Map<string, { handlers: Handlers; close: ReturnType<typeof vi.fn> }>();
  let count = 0;
  const provider = {
    simulated: true as const,
    open: vi.fn((url: string, handlers: Handlers) => {
      const socket = { handlers, close: vi.fn() };
      sockets.set(`socket-${++count}`, socket);
      if (url !== directed && url !== 'wss://eventsub.wss.twitch.tv/ws')
        throw new Error('Unexpected socket URL');
      return socket;
    }),
    subscribe: vi.fn<SimulatedEventSubProvider['subscribe']>().mockResolvedValue(undefined),
  };
  const access = vi
    .fn<(reason: 'reconnect' | 'periodic', signal: AbortSignal) => Promise<string | undefined>>()
    .mockResolvedValue(token);
  const permitted = vi.fn(() => true);
  const reconcile = vi.fn<(signal: AbortSignal) => Promise<void>>().mockResolvedValue(undefined);
  const notification = vi.fn();
  const client = new EventSubClient({
    clock,
    provider,
    access,
    permitted,
    reconcile,
    notification,
    ...(onActivePoll === undefined ? {} : { onActivePoll }),
    broadcasterId: 'fixture-broadcaster',
  });
  const socket = (number: number) => {
    const result = sockets.get(`socket-${number}`);
    if (result === undefined) throw new Error('Unexpected fixture socket');
    return result;
  };
  return { clock, provider, access, permitted, reconcile, notification, client, socket };
}

describe('simulated EventSub lifecycle', () => {
  it('starts only after validation, subscribes once after welcome and hands off without resubscribing', async () => {
    const f = fixture();
    await f.client.start();
    expect(f.client.state).toBe('awaiting-welcome');
    expect(f.provider.subscribe).not.toHaveBeenCalled();
    await f.socket(1).handlers.message(welcome('old'));
    await f.socket(1).handlers.message(welcome('old'));
    expect(f.provider.subscribe.mock.calls.map(([r]) => [r.type, r.version])).toEqual([
      ['stream.online', '1'],
      ['stream.offline', '1'],
      ['channel.update', '2'],
    ]);
    expect(f.reconcile).toHaveBeenCalledOnce();
    await f.socket(1).handlers.message(reconnect());
    await f.socket(1).handlers.message(reconnect());
    expect(f.provider.open).toHaveBeenCalledTimes(2);
    expect(f.socket(1).close).not.toHaveBeenCalled();
    await f.socket(2).handlers.message(welcome('old'));
    expect(f.socket(1).close).toHaveBeenCalledOnce();
    expect(f.client.connected).toBe(true);
    expect(f.provider.subscribe).toHaveBeenCalledTimes(3);
    await f.socket(1).handlers.close();
    expect(f.client.state).toBe('active');
    await f.client.stop();
    expect(f.socket(2).close).toHaveBeenCalledOnce();
  });

  it.each(['welcome', 'keepalive', 'dropped', 'handoff'] as const)(
    'backs off on %s loss, creates fresh subscriptions and reconciles before forwarding',
    async (kind) => {
      const f = fixture();
      await f.client.start();
      if (kind !== 'welcome') await f.socket(1).handlers.message(welcome('old'));
      if (kind === 'handoff') await f.socket(1).handlers.message(reconnect());
      if (kind === 'dropped') await f.socket(1).handlers.close();
      else {
        f.clock.now.mockReturnValue(22_000);
        await f.client.poll();
      }
      expect(f.client.state).toBe('backoff');
      await f.client.poll();
      expect(f.provider.open).toHaveBeenCalledTimes(kind === 'handoff' ? 2 : 1);
      f.clock.now.mockReturnValue(24_000);
      await f.client.poll();
      const active = f.socket(kind === 'handoff' ? 3 : 2);
      let release!: () => void;
      let entered!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      f.reconcile.mockImplementationOnce(async () => {
        entered();
        await barrier;
      });
      const welcoming = active.handlers.message(welcome('fresh'));
      await ready;
      const forwarded = active.handlers.message(message('notification', 'fresh-event'));
      expect(f.notification).not.toHaveBeenCalled();
      expect(f.client.connected).toBe(false);
      release();
      await Promise.all([welcoming, forwarded]);
      expect(f.provider.subscribe.mock.calls.filter(([r]) => r.sessionId === 'fresh')).toHaveLength(
        3,
      );
      expect(f.notification).toHaveBeenCalledOnce();
    },
  );

  it('closes active sockets when a reconnect credential check fails and rejects an untrusted redirect', async () => {
    const stopped = fixture();
    await stopped.client.start();
    await stopped.socket(1).handlers.message(welcome('old'));
    stopped.access.mockResolvedValue(undefined);
    await stopped.socket(1).handlers.message(reconnect());
    expect(stopped.client.state).toBe('credential-blocked');
    expect(stopped.provider.open).toHaveBeenCalledOnce();
    expect(stopped.socket(1).close).toHaveBeenCalledOnce();

    const bad = fixture();
    await bad.client.start();
    await bad.socket(1).handlers.message(welcome('old'));
    await bad.socket(1).handlers.message(reconnect('wss://invalid.example/ws'));
    expect(bad.client.state).toBe('backoff');
    expect(bad.provider.open).toHaveBeenCalledOnce();
  });

  it('does not subscribe or forward when the privacy gate closes after awaited work', async () => {
    const f = fixture();
    await f.client.start();
    f.provider.subscribe.mockImplementationOnce(async () => {
      f.permitted.mockReturnValue(false);
    });
    await f.socket(1).handlers.message(welcome('old'));
    expect(f.provider.subscribe).toHaveBeenCalledOnce();
    expect(f.reconcile).not.toHaveBeenCalled();
    expect(f.notification).not.toHaveBeenCalled();
    expect(f.client.state).toBe('credential-blocked');
  });

  it('backs off through a simulated provider rate-limit boundary', async () => {
    const f = fixture();
    f.provider.subscribe.mockRejectedValueOnce(new EventSubRateLimited(60_000));
    await f.client.start();
    await f.socket(1).handlers.message(welcome('first'));
    expect(f.client.state).toBe('backoff');
    f.clock.now.mockReturnValue(59_999);
    await f.client.poll();
    expect(f.provider.open).toHaveBeenCalledOnce();
    f.clock.now.mockReturnValue(60_000);
    await f.client.poll();
    expect(f.provider.open).toHaveBeenCalledTimes(2);
  });
});

function stalled<T>() {
  let resolve!: (value: T) => void;
  let record!: (signal: AbortSignal) => void;
  const entered = new Promise<AbortSignal>((ready) => {
    record = ready;
  });
  const unresolved = new Promise<T>((done) => {
    resolve = done;
  });
  return {
    entered,
    resolve,
    work(signal: AbortSignal): Promise<T> {
      record(signal);
      return unresolved;
    },
  };
}

describe('QA-24-05 stalled transport operations', () => {
  it('poll cancels a stalled pre-session access and ignores its late token', async () => {
    const f = fixture();
    const gate = stalled<string | undefined>();
    f.access.mockImplementationOnce((_reason, signal) => gate.work(signal));
    const initial = f.client.start();
    const signal = await gate.entered;
    f.clock.now.mockReturnValue(11_000);
    await f.client.poll();
    await initial;
    expect(signal.aborted).toBe(true);
    expect(f.client.state).toBe('backoff');
    gate.resolve(token);
    expect(f.provider.open).not.toHaveBeenCalled();
  });

  it('poll expires welcome while subscription is stalled and detached from the queue', async () => {
    const f = fixture();
    const gate = stalled<void>();
    f.provider.subscribe.mockImplementationOnce((_request, signal) => gate.work(signal));
    await f.client.start();
    const welcoming = f.socket(1).handlers.message(welcome('old'));
    const signal = await gate.entered;
    f.clock.now.mockReturnValue(11_000);
    await f.client.poll();
    await welcoming;
    expect(signal.aborted).toBe(true);
    expect(f.socket(1).close).toHaveBeenCalledOnce();
    expect(f.reconcile).not.toHaveBeenCalled();
    gate.resolve(undefined);
    expect(f.provider.subscribe).toHaveBeenCalledOnce();
  });

  it('stop returns during stalled reconciliation and late completion cannot publish or reconnect', async () => {
    const f = fixture();
    const gate = stalled<void>();
    f.reconcile.mockImplementationOnce((signal) => gate.work(signal));
    await f.client.start();
    const welcoming = f.socket(1).handlers.message(welcome('old'));
    const signal = await gate.entered;
    const queued = f.socket(1).handlers.message(message('notification', 'late-fixture'));
    await f.client.stop();
    expect(signal.aborted).toBe(true);
    expect(f.client.state).toBe('disconnected');
    expect(f.socket(1).close).toHaveBeenCalledOnce();
    gate.resolve(undefined);
    await Promise.all([queued, welcoming, f.client.poll()]);
    expect(f.notification).not.toHaveBeenCalled();
    expect(f.provider.open).toHaveBeenCalledOnce();
  });

  it('does not open a socket for a start queued before stop and immediate restart', async () => {
    const f = fixture();
    const previous = f.client.start();
    const stopping = f.client.stop();
    await Promise.all([previous, stopping, f.client.start()]);
    expect(f.provider.open).toHaveBeenCalledOnce();
    expect(f.client.state).toBe('awaiting-welcome');
  });

  it('enforces an operation deadline without a queued or external poll', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const f = fixture();
      const gate = stalled<void>();
      f.reconcile.mockImplementationOnce((signal) => gate.work(signal));
      await f.client.start();
      const welcoming = f.socket(1).handlers.message(welcome('old'));
      const signal = await gate.entered;
      await vi.advanceTimersByTimeAsync(10_000);
      await welcoming;
      expect(signal.aborted).toBe(true);
      expect(f.client.state).toBe('backoff');
      expect(f.socket(1).close).toHaveBeenCalledOnce();
      gate.resolve(undefined);
      expect(f.notification).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

it('processes keepalives while optional background work is pending and tolerates its rejection', async () => {
  const background = vi.fn<(signal: AbortSignal) => Promise<void>>().mockResolvedValue(undefined);
  let enter!: () => void;
  let fail!: (error: Error) => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const result = new Promise<void>((_resolve, reject) => {
    fail = reject;
  });
  background.mockImplementationOnce(() => {
    enter();
    return result;
  });
  const f = fixture(background);
  await f.client.start();
  await f.socket(1).handlers.message(welcome('old'));
  f.clock.now.mockReturnValue(19_000);
  const polling = f.client.poll();
  await entered;
  f.clock.now.mockReturnValue(20_000);
  const keepalive = f.socket(1).handlers.message(message('session_keepalive', 'keepalive'));
  await keepalive;
  f.clock.now.mockReturnValue(22_000);
  fail(new Error('Optional fixture history unavailable'));
  await polling;
  await f.client.poll();
  expect(f.client.connected).toBe(true);
  expect(f.provider.open).toHaveBeenCalledOnce();
  await f.client.stop();
});

it('honors a directed welcome received in time while notification delivery is queued', async () => {
  const f = fixture();
  await f.client.start();
  await f.socket(1).handlers.message(welcome('old'));
  await f.socket(1).handlers.message(reconnect());
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const delivery = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.notification.mockImplementationOnce(() => {
    enter();
    return delivery;
  });
  f.clock.now.mockReturnValue(5000);
  const waiting = f.socket(1).handlers.message(message('notification', 'delayed'));
  await entered;
  f.clock.now.mockReturnValue(10_500);
  const replacement = f.socket(2).handlers.message(welcome('replacement'));
  f.clock.now.mockReturnValue(11_500);
  const watchdog = f.client.poll();
  release();
  await Promise.all([waiting, replacement, watchdog]);
  expect(f.client.state).toBe('active');
  expect(f.socket(1).close).toHaveBeenCalledOnce();
  expect(f.socket(2).close).not.toHaveBeenCalled();
  expect(f.reconcile).toHaveBeenCalledOnce();
  await f.client.stop();
});

it('drains aborted delivery while adapter cleanup remains the callback responsibility', async () => {
  const f = fixture();
  await f.client.start();
  await f.socket(1).handlers.message(welcome('old'));
  let enter!: () => void;
  let finish!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const finishing = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const committed = vi.fn();
  const cleaned = vi.fn();
  f.notification.mockImplementationOnce(async (_raw: unknown, signal: AbortSignal) => {
    enter();
    await finishing;
    if (!signal.aborted) committed();
    cleaned();
  });
  const delivery = f.socket(1).handlers.message(message('notification', 'callback'));
  await entered;
  await f.client.stop();
  await delivery;
  expect(f.client.connected).toBe(false);
  expect(cleaned).not.toHaveBeenCalled();
  finish();
  await finishing;
  expect(cleaned).toHaveBeenCalledOnce();
  expect(committed).not.toHaveBeenCalled();
});

it.each(['releases', 'denies', 'expires'] as const)(
  'keeps an independent periodic access bound when access %s',
  async (outcome) => {
    const f = fixture();
    await f.client.start();
    await f.socket(1).handlers.message(welcome('old'));
    const access = stalled<string | undefined>();
    f.access.mockImplementationOnce((_reason, signal) => access.work(signal));
    f.clock.now.mockReturnValue(20000);
    const polling = f.client.poll();
    const signal = await access.entered;
    f.clock.now.mockReturnValue(20500);
    const keepalive = f.socket(1).handlers.message(message('session_keepalive', 'renew'));
    f.clock.now.mockReturnValue(22000);
    const watchdog = f.client.poll();
    expect(signal.aborted).toBe(false);
    expect(f.client.connected).toBe(true);
    if (outcome === 'expires') {
      f.clock.now.mockReturnValue(30000);
      await f.client.poll();
      expect(signal.aborted).toBe(true);
      access.resolve(token);
    } else {
      access.resolve(outcome === 'denies' ? undefined : token);
    }
    await Promise.all([polling, keepalive, watchdog]);
    expect(f.client.state).toBe(
      { releases: 'active', denies: 'credential-blocked', expires: 'backoff' }[outcome],
    );
    expect(f.provider.open).toHaveBeenCalledOnce();
    await f.client.stop();
  },
);

it('lets a directed handoff validate access past the renewed old socket deadline', async () => {
  const f = fixture();
  await f.client.start();
  await f
    .socket(1)
    .handlers.message(
      message('session_welcome', 'old', { id: 'old', keepalive_timeout_seconds: 5 }),
    );
  await f.socket(1).handlers.message(reconnect());
  const gate = stalled<string | undefined>();
  f.access.mockImplementationOnce((_reason, signal) => gate.work(signal));
  f.clock.now.mockReturnValue(2000);
  const replacing = f.socket(2).handlers.message(welcome('replacement'));
  const accessSignal = await gate.entered;
  f.clock.now.mockReturnValue(5900);
  const keepalive = f.socket(1).handlers.message(message('session_keepalive', 'stay-live'));
  f.clock.now.mockReturnValue(6500);
  const watchdog = f.client.poll();
  expect(accessSignal.aborted).toBe(false);
  gate.resolve(token);
  await Promise.all([watchdog, keepalive, replacing]);
  expect(f.client.connected).toBe(true);
  expect(f.socket(1).close).toHaveBeenCalledOnce();
  expect(f.provider.subscribe).toHaveBeenCalledTimes(3);
  await f.client.stop();
});

it('does not queue periodic credential work ahead of a fresh welcome', async () => {
  const f = fixture();
  await f.client.start();
  await f.client.poll();
  expect(f.access.mock.calls.map(([reason]) => reason)).toEqual(['reconnect']);
  await f.socket(1).handlers.message(welcome('fresh'));
  expect(f.client.connected).toBe(true);
  await f.client.stop();
});
