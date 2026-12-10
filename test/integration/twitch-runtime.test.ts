import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadEnv, type Env } from '../../src/config/env.js';
import { SettingsService } from '../../src/config/settings-service.js';
import { AuditRepository } from '../../src/db/repositories/audit-repository.js';
import { OutboxRepository } from '../../src/db/repositories/outbox-repository.js';
import { SettingsRepository } from '../../src/db/repositories/settings-repository.js';
import { RefreshNotConsumed } from '../../src/twitch/auth.js';
import { CredentialGuard } from '../../src/twitch/credential-guard.js';
import type { EventSubSocket } from '../../src/twitch/eventsub-adapter.js';
import type { HttpRequest, HttpResponse, HttpTransport } from '../../src/twitch/http-transport.js';
import { TwitchOAuthAdapter } from '../../src/twitch/oauth-adapter.js';
import { createTwitchRuntime, deriveTwitchKey, parseGate } from '../../src/twitch/runtime.js';
import { runTwitchSetup } from '../../src/twitch/setup.js';
import { TokenCipher, TwitchTokenStore } from '../../src/twitch/token-store.js';
import { createTestDb, FIXTURES, makeTestTombstones, testLogger } from '../helpers.js';

const epoch = Date.UTC(2026, 11, 10, 15);
const broadcasterId = '170001';
const clientId = 'fixture-client-id';
const keyMaterial = 'fixture-encryption-key-material-0123456789';
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function envWith(overrides: Record<string, string | undefined>): Env {
  return loadEnv({
    DISCORD_TOKEN: 'x'.repeat(59),
    DISCORD_CLIENT_ID: FIXTURES.clientId,
    DISCORD_GUILD_ID: FIXTURES.guildId,
    TWITCH_CLIENT_ID: clientId,
    TWITCH_CLIENT_SECRET: 'fixture-client-secret',
    TWITCH_BROADCASTER_ID: broadcasterId,
    TOKEN_ENCRYPTION_KEY: keyMaterial,
    ...overrides,
  });
}

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): HttpResponse {
  return {
    status,
    header: (name) => headers[name.toLowerCase()] ?? null,
    text: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

class FakeSocket implements EventSubSocket {
  private listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
  closed = false;
  constructor(readonly url: string) {}
  addEventListener(
    type: 'message' | 'close' | 'error',
    listener: (event: { data?: unknown }) => void,
  ): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close(): void {
    this.closed = true;
  }
  emit(data: unknown): void {
    for (const listener of this.listeners.get('message') ?? [])
      listener({ data: typeof data === 'string' ? data : JSON.stringify(data) });
  }
  emitClose(): void {
    for (const listener of this.listeners.get('close') ?? []) listener({});
  }
}

const welcome = (id: string) => ({
  metadata: { message_type: 'session_welcome', message_id: `welcome-${id}` },
  payload: { session: { id, keepalive_timeout_seconds: 30 } },
});

function fixture(overrides: Record<string, string | undefined> = {}) {
  const db = createTestDb();
  const dir = mkdtempSync(join(tmpdir(), 'twitch-runtime-'));
  const { store: tombstones, dir: tombstoneDir } = makeTestTombstones();
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(tombstoneDir, { recursive: true, force: true });
  });
  let now = epoch;
  const clock = { now: () => now, set: (value: number) => (now = value) };
  const settings = new SettingsService(
    db,
    new SettingsRepository(db),
    new AuditRepository(db),
    testLogger,
  );
  const calls: Array<{ url: string; request: HttpRequest }> = [];
  let liveStream: unknown = { data: [] };
  const transport: HttpTransport = async (url, request) => {
    calls.push({ url, request });
    if (url.startsWith('https://id.twitch.tv/oauth2/validate'))
      return jsonResponse(200, { client_id: clientId, user_id: broadcasterId, scopes: [] });
    if (
      url.startsWith('https://api.twitch.tv/helix/eventsub/subscriptions') &&
      request.method === 'POST'
    )
      return jsonResponse(202, { data: [{ id: 'sub', status: 'enabled' }] });
    if (url.startsWith('https://api.twitch.tv/helix/streams')) return jsonResponse(200, liveStream);
    if (url.startsWith('https://api.twitch.tv/helix/videos'))
      return jsonResponse(200, { data: [] });
    throw new Error(`Unexpected transport call: ${url}`);
  };
  const sockets: FakeSocket[] = [];
  let queue: Promise<unknown> = Promise.resolve();
  const runExclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const current = queue.then(work);
    queue = current.catch(() => undefined);
    return current;
  };
  const makeRuntime = (envOverrides: Record<string, string | undefined> = {}) =>
    createTwitchRuntime({
      env: envWith({ ...overrides, ...envOverrides }),
      db,
      settings,
      outbox: new OutboxRepository(db),
      tombstones,
      clock,
      guildId: FIXTURES.guildId,
      guardDir: dir,
      runExclusive,
      permitted: () => true,
      transport,
      socketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
  const grant = (expiresAt = epoch + 3_600_000) => {
    const identity = { clientId, broadcasterId };
    const { key, keyId } = deriveTwitchKey(keyMaterial);
    const guard = new CredentialGuard(dir, key, identity);
    const store = new TwitchTokenStore(db, new TokenCipher(keyId, key, identity));
    const generation = guard.stageGrant();
    store.save(
      { accessToken: 'a'.repeat(59), refreshToken: 'b'.repeat(59), expiresAt, scopes: [] },
      generation,
      now,
    );
    guard.activate(generation);
    return { guard, store, generation };
  };
  return {
    db,
    dir,
    clock,
    settings,
    calls,
    sockets,
    makeRuntime,
    grant,
    setLive: (value: unknown) => (liveStream = value),
    runExclusive,
    tombstones,
  };
}

describe('Step 3 gates (negative controls)', () => {
  it('parses gates strictly', () => {
    expect(parseGate('true')).toBe('enabled');
    expect(parseGate('false')).toBe('disabled');
    expect(parseGate(undefined)).toBe('disabled');
    expect(parseGate('')).toBe('disabled');
    expect(parseGate('TRUE')).toBe('malformed');
    expect(parseGate('1')).toBe('malformed');
    expect(parseGate('yes')).toBe('malformed');
  });

  it('constructs nothing with complete dummy config while the runtime gate is off or malformed', () => {
    const f = fixture();
    expect(f.makeRuntime()).toBeUndefined();
    expect(f.makeRuntime({ TWITCH_RUNTIME_ENABLED: 'yes' })).toBeUndefined();
    expect(
      f.makeRuntime({ TWITCH_RUNTIME_ENABLED: 'true', TWITCH_CLIENT_SECRET: undefined }),
    ).toBeUndefined();
    expect(f.calls).toHaveLength(0);
    expect(f.sockets).toHaveLength(0);
  });

  it('runtime on with collection closed or malformed starts no socket, subscription or token use', async () => {
    const f = fixture();
    f.grant();
    for (const collection of [undefined, 'false', 'banana']) {
      const runtime = f.makeRuntime({
        TWITCH_RUNTIME_ENABLED: 'true',
        TWITCH_COLLECTION_ENABLED: collection,
      });
      expect(runtime).toBeDefined();
      runtime!.start();
      runtime!.tick();
      expect(runtime!.status().eventSub).toBe('disconnected');
      expect(runtime!.readLive()).toBeNull();
      await runtime!.stop();
    }
    expect(f.calls).toHaveLength(0);
    expect(f.sockets).toHaveLength(0);
  });
});

describe('Step 3 collection flow', () => {
  it('subscribes, reconciles and reports live state through production adapters', async () => {
    const f = fixture();
    f.grant();
    const runtime = f.makeRuntime({
      TWITCH_RUNTIME_ENABLED: 'true',
      TWITCH_COLLECTION_ENABLED: 'true',
    })!;
    runtime.start();
    await vi.waitFor(() => expect(f.sockets).toHaveLength(1));
    expect(f.sockets[0]!.url).toBe('wss://eventsub.wss.twitch.tv/ws');
    f.sockets[0]!.emit(welcome('session-1'));
    await vi.waitFor(() => expect(runtime.status().eventSub).toBe('active'));
    const subscriptions = f.calls.filter((call) => call.url.includes('/eventsub/subscriptions'));
    expect(subscriptions).toHaveLength(3);
    expect(JSON.parse(subscriptions[0]!.request.body!)).toMatchObject({
      type: 'stream.online',
      version: '1',
      condition: { broadcaster_user_id: broadcasterId },
      transport: { method: 'websocket', session_id: 'session-1' },
    });
    expect(runtime.readLive()).toBeNull();

    const startedAt = new Date(epoch - 60_000).toISOString();
    f.setLive({
      data: [
        {
          id: 'stream-1',
          user_id: broadcasterId,
          type: 'live',
          started_at: startedAt,
          title: 'Fixture stream',
          game_id: '123',
          game_name: 'Fixture Game',
        },
      ],
    });
    f.sockets[0]!.emit({
      metadata: {
        message_type: 'notification',
        message_id: 'msg-1',
        message_timestamp: new Date(epoch).toISOString(),
        subscription_type: 'stream.online',
        subscription_version: '1',
      },
      payload: {
        subscription: { type: 'stream.online', version: '1' },
        event: { broadcaster_user_id: broadcasterId, id: 'stream-1', started_at: startedAt },
      },
    });
    await vi.waitFor(() => expect(runtime.readLive()?.title).toBe('Fixture stream'));
    // Announcement dispatch remains separately gated: no announce job is
    // dispatched by collection alone (reservation may exist, send may not).
    const announce = f.db
      .prepare(
        "SELECT COUNT(*) AS n FROM outbox_jobs WHERE kind = 'announce' AND state = 'dispatching'",
      )
      .get() as { n: number };
    expect(announce.n).toBe(0);
    await runtime.stop();
    expect(f.sockets[0]!.closed).toBe(true);
  });

  it('evaluates keepalive deadlines on tick and enters backoff', async () => {
    const f = fixture();
    f.grant();
    const runtime = f.makeRuntime({
      TWITCH_RUNTIME_ENABLED: 'true',
      TWITCH_COLLECTION_ENABLED: 'true',
    })!;
    runtime.start();
    await vi.waitFor(() => expect(f.sockets).toHaveLength(1));
    f.sockets[0]!.emit(welcome('session-1'));
    await vi.waitFor(() => expect(runtime.status().eventSub).toBe('active'));
    f.clock.set(epoch + 31_000);
    runtime.tick();
    expect(runtime.status().eventSub).toBe('backoff');
    await runtime.stop();
  });

  it('does not deadlock when ticks run while credential work holds the executor', async () => {
    const f = fixture();
    f.grant();
    const runtime = f.makeRuntime({
      TWITCH_RUNTIME_ENABLED: 'true',
      TWITCH_COLLECTION_ENABLED: 'true',
    })!;
    runtime.start();
    await vi.waitFor(() => expect(f.sockets).toHaveLength(1));
    f.sockets[0]!.emit(welcome('session-1'));
    await vi.waitFor(() => expect(runtime.status().eventSub).toBe('active'));
    let release!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => (entered = resolve));
    const held = f.runExclusive(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
          entered();
        }),
    );
    await enteredPromise;
    // Ticks must return promptly and still evaluate deadlines.
    runtime.tick();
    f.clock.set(epoch + 31_000);
    runtime.tick();
    expect(runtime.status().eventSub).toBe('backoff');
    release();
    await held;
    await runtime.stop();
  });
});

describe('Twitch-shaped OAuth adapter', () => {
  const clock = { now: () => epoch };
  const adapter = (transport: HttpTransport) =>
    new TwitchOAuthAdapter({
      clientId,
      clientSecret: 'fixture-secret',
      broadcasterId,
      clock,
      transport,
    });

  it('normalizes wire fields with the injected clock', async () => {
    const pair = await adapter(async () =>
      jsonResponse(200, {
        access_token: 'a'.repeat(59),
        refresh_token: 'b'.repeat(59),
        expires_in: 3600,
        scope: [],
        token_type: 'bearer',
      }),
    ).exchange(
      {
        code: 'fixture-code',
        verifier: 'fixture-verifier',
        redirectUri: 'http://localhost:43821/oauth/callback',
      },
      new AbortController().signal,
    );
    expect(pair).toEqual({
      accessToken: 'a'.repeat(59),
      refreshToken: 'b'.repeat(59),
      expiresAt: epoch + 3_600_000,
      scopes: [],
    });
  });

  it('normalizes a space-delimited scope string and rejects malformed variants', async () => {
    const signal = new AbortController().signal;
    const scoped = await adapter(async () =>
      jsonResponse(200, {
        access_token: 'a'.repeat(59),
        refresh_token: 'b'.repeat(59),
        expires_in: 60,
        scope: 'user:read:email channel:read:stream_key',
      }),
    ).refresh('b'.repeat(59), signal);
    expect((scoped as { scopes: string[] }).scopes).toEqual([
      'user:read:email',
      'channel:read:stream_key',
    ]);
    for (const body of [
      { access_token: 'a', expires_in: 60 },
      { access_token: 'a', refresh_token: 'b', expires_in: -5 },
      { access_token: 'a', refresh_token: 'b', expires_in: '3600' },
      'not json',
    ]) {
      await expect(
        adapter(async () => jsonResponse(200, body)).refresh('b'.repeat(59), signal),
      ).rejects.toThrow();
    }
  });

  it('classifies refresh rejection conservatively', async () => {
    const signal = new AbortController().signal;
    await expect(
      adapter(async () => jsonResponse(400, { status: 400, message: 'Invalid client' })).refresh(
        'b'.repeat(59),
        signal,
      ),
    ).rejects.toBeInstanceOf(RefreshNotConsumed);
    await expect(
      adapter(async () =>
        jsonResponse(400, { status: 400, message: 'Invalid refresh token' }),
      ).refresh('b'.repeat(59), signal),
    ).rejects.not.toBeInstanceOf(RefreshNotConsumed);
  });

  it('validate maps identity fields and treats 401 as definitive invalid', async () => {
    const signal = new AbortController().signal;
    await expect(
      adapter(async () =>
        jsonResponse(200, {
          client_id: clientId,
          user_id: broadcasterId,
          scopes: [],
          expires_in: 10,
        }),
      ).validate('a'.repeat(59), signal),
    ).resolves.toEqual({ clientId, broadcasterId, scopes: [] });
    await expect(
      adapter(async () =>
        jsonResponse(401, { status: 401, message: 'invalid access token' }),
      ).validate('a'.repeat(59), signal),
    ).resolves.toBeNull();
    // Missing scopes is not evidence of an empty scope set.
    await expect(
      adapter(async () =>
        jsonResponse(200, { client_id: clientId, user_id: broadcasterId, expires_in: 10 }),
      ).validate('a'.repeat(59), signal),
    ).rejects.toThrow();
  });
});

describe('EventSub adapter boundaries', () => {
  it('maps 429 to EventSubRateLimited with the reset horizon', async () => {
    const { TwitchEventSubAdapter } = await import('../../src/twitch/eventsub-adapter.js');
    const { EventSubRateLimited } = await import('../../src/twitch/eventsub.js');
    const adapter = new TwitchEventSubAdapter({
      clientId,
      clock: { now: () => epoch },
      transport: async () =>
        jsonResponse(
          429,
          { error: 'Too Many Requests' },
          { 'ratelimit-reset': String(epoch / 1000 + 120) },
        ),
    });
    await expect(
      adapter.subscribe(
        {
          type: 'stream.online',
          version: '1',
          sessionId: 'session-1',
          userToken: 'a'.repeat(59),
          broadcasterId,
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ retryAt: epoch + 120_000 });
    await expect(
      adapter.subscribe(
        {
          type: 'stream.online',
          version: '1',
          sessionId: 'session-1',
          userToken: 'a'.repeat(59),
          broadcasterId,
        },
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(EventSubRateLimited);
  });

  it('drops malformed and oversized frames instead of forwarding partial evidence', async () => {
    const { TwitchEventSubAdapter } = await import('../../src/twitch/eventsub-adapter.js');
    let socket!: FakeSocket;
    const adapter = new TwitchEventSubAdapter({
      clientId,
      clock: { now: () => epoch },
      socketFactory: (url) => (socket = new FakeSocket(url)),
    });
    const received: unknown[] = [];
    adapter.open('wss://eventsub.wss.twitch.tv/ws', {
      message: async (message) => {
        received.push(message);
      },
      close: async () => undefined,
    });
    socket.emit('not json');
    socket.emit('x'.repeat(70_000));
    // 40k two-byte characters: under the cap in characters, over in bytes.
    socket.emit(JSON.stringify({ pad: 'é'.repeat(40_000) }));
    socket.emit('[1,2,3]');
    socket.emit(welcome('session-1'));
    await vi.waitFor(() => expect(received).toHaveLength(1));
  });

  it('cancellation: an aborted refresh leaves no usable replacement', async () => {
    const controller = new AbortController();
    const adapter = new TwitchOAuthAdapter({
      clientId,
      clientSecret: 'fixture-secret',
      broadcasterId,
      clock: { now: () => epoch },
      transport: (_url, request) =>
        new Promise((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        }),
    });
    const pending = adapter.refresh('b'.repeat(59), controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow('aborted');
  });
});

describe('owner setup CLI boundary', () => {
  it('refuses without publisher exclusion and mutates nothing', async () => {
    const f = fixture();
    const { guard, store } = f.grant();
    const result = await runTwitchSetup('revoke', {
      env: envWith({}),
      db: f.db,
      clock: f.clock,
      guardDir: f.dir,
      exclusionHeld: () => false,
      privacyHealthy: () => true,
      present: () => undefined,
    });
    expect(result.ok).toBe(false);
    expect(guard.inspect().state).toBe('active');
    expect(store.hasRecord()).toBe(true);
  });

  it('retained-token recovery: failed provider cleanup keeps the block and deletes the pair', async () => {
    const f = fixture();
    const { guard, store } = f.grant();
    const provider = {
      exchange: vi.fn(async () => {
        throw new Error('unexpected');
      }),
      validate: vi.fn(async () => null),
      refresh: vi.fn(async () => {
        throw new Error('unexpected');
      }),
      revoke: vi.fn(async () => false),
      subscriptionsCleared: vi.fn(async () => true),
    };
    const result = await runTwitchSetup('revoke', {
      env: envWith({}),
      db: f.db,
      clock: f.clock,
      guardDir: f.dir,
      exclusionHeld: () => true,
      privacyHealthy: () => true,
      present: () => undefined,
      provider,
    });
    expect(result.ok).toBe(false);
    expect(provider.revoke).toHaveBeenCalledOnce();
    expect(guard.inspect().state).toBe('blocked');
    expect(store.hasRecord()).toBe(false);
    // A second revoke cannot retry with retained material: no pair exists.
    const again = await runTwitchSetup('revoke', {
      env: envWith({}),
      db: f.db,
      clock: f.clock,
      guardDir: f.dir,
      exclusionHeld: () => true,
      privacyHealthy: () => true,
      present: () => undefined,
      provider,
    });
    expect(again.ok).toBe(false);
    expect(provider.revoke).toHaveBeenCalledOnce();
    expect(guard.inspect().state).toBe('blocked');
  });

  it('confirmed cleanup clears revocation; fresh grant requires recover mode', async () => {
    const f = fixture();
    f.grant();
    const provider = {
      exchange: vi.fn(async () => ({
        accessToken: 'c'.repeat(59),
        refreshToken: 'd'.repeat(59),
        expiresAt: epoch + 3_600_000,
        scopes: [],
      })),
      validate: vi.fn(async () => ({ clientId, broadcasterId, scopes: [] })),
      refresh: vi.fn(async () => {
        throw new Error('unexpected');
      }),
      revoke: vi.fn(async () => true),
      subscriptionsCleared: vi.fn(async () => true),
    };
    const base = {
      env: envWith({}),
      db: f.db,
      clock: f.clock,
      guardDir: f.dir,
      exclusionHeld: () => true,
      privacyHealthy: () => true,
      present: () => undefined,
      provider,
    };
    await expect(runTwitchSetup('revoke', base)).resolves.toMatchObject({ ok: true });
    // Initial mode refuses over an existing blocked grant record.
    await expect(runTwitchSetup('authorize', base)).rejects.toThrow();
  });

  it('authorize/recover require privacy health; local revocation is not obstructed', async () => {
    const f = fixture();
    const { guard, store } = f.grant();
    const provider = {
      exchange: vi.fn(async () => {
        throw new Error('must not exchange while privacy health fails');
      }),
      validate: vi.fn(async () => null),
      refresh: vi.fn(async () => {
        throw new Error('unexpected');
      }),
      revoke: vi.fn(async () => true),
      subscriptionsCleared: vi.fn(async () => true),
    };
    const base = {
      env: envWith({}),
      db: f.db,
      clock: f.clock,
      guardDir: f.dir,
      exclusionHeld: () => true,
      privacyHealthy: () => false,
      present: () => undefined,
      provider,
    };
    await expect(runTwitchSetup('authorize', base)).resolves.toMatchObject({ ok: false });
    await expect(runTwitchSetup('recover', base)).resolves.toMatchObject({ ok: false });
    expect(provider.exchange).not.toHaveBeenCalled();
    expect(guard.inspect().state).toBe('active');
    // Revocation still proceeds and deletes the local pair.
    await expect(runTwitchSetup('revoke', base)).resolves.toMatchObject({ ok: true });
    expect(provider.revoke).toHaveBeenCalledOnce();
    expect(guard.inspect().state).toBe('blocked');
    expect(store.hasRecord()).toBe(false);
  });
});

describe('Helix rate-limit handling', () => {
  it('retains the reset horizon and suppresses reads until it passes', async () => {
    const { TwitchHelixAdapter } = await import('../../src/twitch/helix-adapter.js');
    const { HelixClient, HelixRateLimitedError } = await import('../../src/twitch/helix.js');
    let now = epoch;
    const clock = { now: () => now };
    let calls = 0;
    const adapter = new TwitchHelixAdapter({
      clientId,
      clock,
      transport: async () => {
        calls += 1;
        return calls === 1
          ? jsonResponse(
              429,
              { error: 'Too Many Requests' },
              { 'ratelimit-reset': String(epoch / 1000 + 120) },
            )
          : jsonResponse(200, { data: [] });
      },
    });
    const helix = new HelixClient(
      broadcasterId,
      adapter,
      async () => 'a'.repeat(59),
      () => true,
      undefined,
      clock,
    );
    const signal = new AbortController().signal;
    await expect(helix.getStreams(signal)).rejects.toBeInstanceOf(HelixRateLimitedError);
    // Per-tick retries before reset never reach the provider.
    await expect(helix.getStreams(signal)).rejects.toMatchObject({
      retryAt: epoch + 120_000,
    });
    expect(calls).toBe(1);
    now = epoch + 120_001;
    await expect(helix.getStreams(signal)).resolves.toBeNull();
    expect(calls).toBe(2);
  });
});
