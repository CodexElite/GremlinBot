import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TwitchAuth, type SimulatedOAuthProvider } from '../../src/twitch/auth.js';
import {
  CredentialGuard,
  durableGuardFiles,
  type GuardFiles,
} from '../../src/twitch/credential-guard.js';
import { createOAuthAttempt, TWITCH_REDIRECT } from '../../src/twitch/oauth-loopback.js';
import {
  clearRestoredTwitchTokens,
  TokenCipher,
  TwitchTokenStore,
} from '../../src/twitch/token-store.js';
import { createTestDb } from '../helpers.js';

const identity = { clientId: 'fixture-app', broadcasterId: 'fixture-broadcaster' };
const key = Buffer.alloc(32, 7);
const fixturePair = {
  accessToken: 'a'.repeat(59),
  refreshToken: 'b'.repeat(59),
  expiresAt: 7_200_000,
  scopes: [],
};
const rotated = {
  accessToken: 'c'.repeat(59),
  refreshToken: 'd'.repeat(59),
  expiresAt: 14_400_000,
  scopes: [],
};
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture(files?: GuardFiles) {
  const db = createTestDb();
  const dir = mkdtempSync(join(tmpdir(), 'twitch-guard-fixture-'));
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const clock = { now: vi.fn(() => 1_000) };
  const guard = new CredentialGuard(dir, key, identity, files);
  const cipher = new TokenCipher('fixture-key', key, identity);
  const store = new TwitchTokenStore(db, cipher);
  const unexpected = async (): Promise<never> => {
    throw new Error('Unexpected simulated provider call');
  };
  const provider = {
    simulated: true as const,
    exchange: vi.fn<SimulatedOAuthProvider['exchange']>(unexpected),
    validate: vi.fn<SimulatedOAuthProvider['validate']>(unexpected),
    refresh: vi.fn<SimulatedOAuthProvider['refresh']>(unexpected),
    revoke: vi.fn<SimulatedOAuthProvider['revoke']>(unexpected),
    subscriptionsCleared: vi.fn<SimulatedOAuthProvider['subscriptionsCleared']>(unexpected),
  };
  let queue: Promise<unknown> = Promise.resolve();
  const permitsTwitch = vi.fn(() => true);
  const auth = new TwitchAuth({
    clock,
    guard,
    identity,
    provider,
    store,
    permitsTwitch,
    exclusive(work) {
      const current = queue.then(work);
      queue = current.catch(() => undefined);
      return current;
    },
  });
  function grant() {
    const generation = guard.stageGrant();
    store.save(fixturePair, generation, clock.now());
    guard.activate(generation);
    return generation;
  }
  const filesAt = (kind: 'guard' | 'sentinel') => join(dir, `twitch-credential-${kind}.json`);
  return { db, dir, clock, guard, store, provider, auth, grant, filesAt, permitsTwitch };
}

describe('dummy-only Twitch OAuth setup', () => {
  it('binds the PKCE challenge and consumes the exact loopback callback once', () => {
    const attempt = createOAuthAttempt({ now: () => 1 }, identity.clientId);
    const url = new URL(attempt.authorizeUrl);
    const state = url.searchParams.get('state');
    expect(url.searchParams.get('redirect_uri')).toBe(TWITCH_REDIRECT);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(Buffer.from(state ?? '', 'base64url')).toHaveLength(32);
    const target = `/oauth/callback?code=fixture-code&state=${state}`;
    const proof = attempt.consume(target, 'localhost:43821', 'GET');
    expect(createHash('sha256').update(proof.verifier).digest('base64url')).toBe(
      url.searchParams.get('code_challenge'),
    );
    expect(() => attempt.consume(target, 'localhost:43821', 'GET')).toThrow('closed');
  });

  it.each(['missing', 'mismatch', 'duplicate', 'wrong host', 'wrong path', 'expired'] as const)(
    'rejects %s evidence and consumes the attempt without exchanging a code',
    (kind) => {
      let now = 1;
      const attempt = createOAuthAttempt({ now: () => now }, identity.clientId);
      const state = new URL(attempt.authorizeUrl).searchParams.get('state');
      let target = `/oauth/callback?code=fixture-code&state=${state}`;
      if (kind === 'missing') target = '/oauth/callback?code=fixture-code';
      if (kind === 'mismatch') target = '/oauth/callback?code=fixture-code&state=wrong';
      if (kind === 'duplicate') target += '&state=wrong';
      if (kind === 'wrong path') target = target.replace('/oauth/callback', '/other');
      if (kind === 'expired') now += 300_000;
      const host = kind === 'wrong host' ? '127.0.0.1:43821' : 'localhost:43821';
      expect(() => attempt.consume(target, host, 'GET')).toThrow('rejected');
      expect(() => attempt.consume(target, host, 'GET')).toThrow('closed');
    },
  );

  it('passes an IPv4 loopback callback to a simulated exchange and activates persisted ciphertext', async () => {
    const f = fixture();
    f.provider.exchange.mockResolvedValue(fixturePair);
    f.provider.validate.mockResolvedValue(identity);
    let response: Promise<number> | undefined;
    await f.auth.authorize((url) => {
      const state = new URL(url).searchParams.get('state');
      response = new Promise((resolve, reject) => {
        get(
          {
            host: '127.0.0.1',
            port: 43821,
            path: `/oauth/callback?code=fixture-code&state=${state}`,
            headers: { Host: 'localhost:43821' },
          },
          (res) => {
            res.resume();
            res.once('end', () => resolve(res.statusCode ?? 0));
          },
        ).once('error', reject);
      });
    }, 'initial');
    expect(await response).toBe(200);
    expect(f.provider.exchange).toHaveBeenCalledOnce();
    expect(f.guard.inspect().state).toBe('active');
    expect(f.auth.status).toBe('ready');
    expect(JSON.stringify(f.db.prepare('SELECT * FROM twitch_tokens').get())).not.toContain(
      fixturePair.accessToken,
    );
  });
});

describe('guard, encryption and token lifecycle', () => {
  it.each([
    'missing guard',
    'missing sentinel',
    'corrupt guard',
    'unreadable sentinel',
    'mismatched',
    'blocked',
    'wrong key',
  ] as const)(
    'fails closed on ordinary startup with %s despite an existing token row',
    async (kind) => {
      const f = fixture();
      f.grant();
      if (kind === 'missing guard') rmSync(f.filesAt('guard'));
      if (kind === 'missing sentinel') rmSync(f.filesAt('sentinel'));
      if (kind === 'corrupt guard') writeFileSync(f.filesAt('guard'), 'malformed');
      if (kind === 'unreadable sentinel') chmodSync(f.filesAt('sentinel'), 0o644);
      if (kind === 'mismatched') {
        const previous = readFileSync(f.filesAt('sentinel'));
        f.guard.block();
        writeFileSync(f.filesAt('sentinel'), previous);
      }
      if (kind === 'blocked') f.guard.block();
      if (kind === 'wrong key') {
        const wrong = new CredentialGuard(f.dir, Buffer.alloc(32, 8), identity);
        expect(wrong.inspect()).toEqual({ state: 'unverified' });
        f.db.prepare("UPDATE twitch_tokens SET access_token_encrypted = 'invalid'").run();
      }
      expect(await f.auth.access('reconnect')).toBeUndefined();
      expect(f.provider.validate).not.toHaveBeenCalled();
      expect(f.provider.refresh).not.toHaveBeenCalled();
      expect(f.store.hasRecord()).toBe(true);
      if (kind === 'missing guard') expect(() => readFileSync(f.filesAt('guard'))).toThrow();
      if (kind === 'missing sentinel') expect(() => readFileSync(f.filesAt('sentinel'))).toThrow();
    },
  );

  it('authenticates purpose and generation, uses fresh nonces and rotates both fields', async () => {
    const f = fixture();
    const generation = f.grant();
    const first = f.db.prepare('SELECT access_token_encrypted FROM twitch_tokens').pluck().get();
    f.store.save(fixturePair, generation, 2_000);
    expect(f.db.prepare('SELECT access_token_encrypted FROM twitch_tokens').pluck().get()).not.toBe(
      first,
    );
    const next = Buffer.alloc(32, 8);
    const nextGuard = new CredentialGuard(f.dir, next, identity);
    await f.auth.rotate(new TokenCipher('next-fixture-key', next, identity), nextGuard);
    const staleStore = new TwitchTokenStore(f.db, new TokenCipher('fixture-key', key, identity));
    expect(() => staleStore.load(generation)).toThrow();
    expect(nextGuard.inspect()).toEqual({ state: 'active', generation });
    expect(f.store.load(generation)).toEqual(fixturePair);
    expect(() => f.store.load('previous-grant')).toThrow();
    f.db.exec('UPDATE twitch_tokens SET access_token_encrypted = refresh_token_encrypted');
    expect(() => f.store.load(generation)).toThrow();
  });

  it('validates on startup and hourly, and shares one refresh on concurrent 401 responses', async () => {
    const f = fixture();
    const generation = f.grant();
    f.provider.validate.mockResolvedValue(identity);
    f.provider.refresh.mockResolvedValue(rotated);
    expect(await f.auth.access('reconnect')).toBe(fixturePair.accessToken);
    expect(await f.auth.access('periodic')).toBe(fixturePair.accessToken);
    expect(f.provider.validate).toHaveBeenCalledTimes(1);
    f.clock.now.mockReturnValue(3_601_001);
    await f.auth.access('periodic');
    expect(f.provider.validate).toHaveBeenCalledTimes(2);
    expect(
      await Promise.all([f.auth.access('unauthorized'), f.auth.access('unauthorized')]),
    ).toEqual([rotated.accessToken, rotated.accessToken]);
    expect(f.provider.refresh).toHaveBeenCalledOnce();
    expect(f.store.load(generation)).toEqual(rotated);
  });

  it('persists a rotated pair before post-refresh validation and blocks a further failed retry', async () => {
    const f = fixture();
    const generation = f.grant();
    f.provider.validate.mockResolvedValueOnce({ ...identity, broadcasterId: 'unrelated-fixture' });
    f.provider.refresh.mockResolvedValue(rotated);
    f.provider.validate.mockRejectedValueOnce(new Error('simulated timeout'));
    expect(await f.auth.access('reconnect')).toBeUndefined();
    expect(f.store.load(generation)).toEqual(rotated);
    expect(await f.auth.access('periodic')).toBeUndefined();
    expect(f.provider.refresh).toHaveBeenCalledOnce();
    expect(f.auth.status).toBe('reauthorize');
  });

  it.each(['before write', 'after rename', 'between records'] as const)(
    'never invokes simulated revoke with an uncertain block write (%s)',
    async (failure) => {
      let fail = false;
      const f = fixture({
        ...durableGuardFiles,
        durableReplace(dir, name, value) {
          if (fail && failure === 'before write') throw new Error('simulated file fsync failure');
          if (fail && failure === 'between records' && name.includes('sentinel'))
            throw new Error('simulated interruption');
          durableGuardFiles.durableReplace(dir, name, value);
          if (fail && failure === 'after rename')
            throw new Error('simulated directory fsync failure');
        },
      });
      f.grant();
      fail = true;
      expect(await f.auth.revoke(async () => undefined)).toBe(false);
      expect(f.provider.revoke).not.toHaveBeenCalled();
      expect(await f.auth.access('reconnect')).toBeUndefined();
      expect(f.provider.validate).not.toHaveBeenCalled();
      expect(f.guard.inspect().state).toBe('unverified');
    },
  );

  it('commits the block before revoke and strips a restored token pair without touching the guard', async () => {
    const f = fixture();
    const generation = f.grant();
    f.provider.revoke.mockImplementation(async () => {
      expect(f.guard.inspect().state).toBe('blocked');
      return false;
    });
    expect(await f.auth.revoke(async () => undefined)).toBe(false);
    expect(f.auth.status).toBe('revocation-pending');
    expect(f.provider.revoke).toHaveBeenCalledOnce();
    expect(f.guard.inspect().state).toBe('blocked');
    expect(f.store.hasRecord()).toBe(false);
    const blocked = readFileSync(f.filesAt('guard'));
    // Model a database restore of the old grants with the external guard left in place.
    f.store.save(fixturePair, generation, 1_000);
    clearRestoredTwitchTokens(f.db);
    expect(f.store.hasRecord()).toBe(false);
    expect(readFileSync(f.filesAt('guard'))).toEqual(blocked);
    expect(await f.auth.access('reconnect')).toBeUndefined();
    expect(f.provider.validate).not.toHaveBeenCalled();
  });

  it('strips restored grants even when guard evidence is absent', async () => {
    const f = fixture();
    f.grant();
    rmSync(f.filesAt('guard'));
    clearRestoredTwitchTokens(f.db);
    expect(f.store.hasRecord()).toBe(false);
    expect(await f.auth.access('reconnect')).toBeUndefined();
    expect(f.provider.validate).not.toHaveBeenCalled();
  });

  it('drains a rotated refresh before revocation without handing out the replacement token', async () => {
    const f = fixture();
    f.grant();
    let entered!: () => void;
    let release!: (value: typeof rotated) => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const response = new Promise<typeof rotated>((resolve) => {
      release = resolve;
    });
    f.provider.refresh.mockImplementationOnce(() => {
      entered();
      return response;
    });
    f.provider.revoke.mockImplementationOnce(async (token) => {
      expect(token).toBe(rotated.accessToken);
      expect(f.guard.inspect().state).toBe('blocked');
      return true;
    });
    f.provider.subscriptionsCleared.mockResolvedValueOnce(true);
    const refreshing = f.auth.access('unauthorized');
    await started;
    const revoking = f.auth.revoke(async () => undefined);
    expect(await f.auth.access('periodic')).toBeUndefined();
    release(rotated);
    expect(await refreshing).toBeUndefined();
    expect(await revoking).toBe(true);
    expect(f.store.hasRecord()).toBe(false);
    expect(f.provider.subscriptionsCleared).toHaveBeenCalledOnce();
  });
});
