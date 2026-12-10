import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RefreshNotConsumed, TwitchAuth, type OAuthProvider } from '../../src/twitch/auth.js';
import {
  CredentialGuard,
  durableGuardFiles,
  type GuardFiles,
} from '../../src/twitch/credential-guard.js';
import {
  createOAuthAttempt,
  listenForOAuth,
  TWITCH_REDIRECT,
} from '../../src/twitch/oauth-loopback.js';
import { HelixClient, HelixUnauthorizedError } from '../../src/twitch/helix.js';
import { TokenCipher, TwitchTokenStore } from '../../src/twitch/token-store.js';
import { applyRestoreGate } from '../../src/core/restore-gate.js';
import { createTestDb } from '../helpers.js';

const identity = { clientId: 'fixture-app', broadcasterId: 'fixture-broadcaster' };
const key = Buffer.alloc(32, 7);
const validatedIdentity = { ...identity, scopes: [] };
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
  vi.useRealTimers();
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
    exchange: vi.fn<OAuthProvider['exchange']>(unexpected),
    validate: vi.fn<OAuthProvider['validate']>(unexpected),
    refresh: vi.fn<OAuthProvider['refresh']>(unexpected),
    revoke: vi.fn<OAuthProvider['revoke']>(unexpected),
    subscriptionsCleared: vi.fn<OAuthProvider['subscriptionsCleared']>(unexpected),
  };
  let queue: Promise<unknown> = Promise.resolve();
  const permitsTwitch = vi.fn(() => true);
  const afterExclusive = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const makeAuth = (selectedGuard = guard, selectedStore = store) =>
    new TwitchAuth({
      clock,
      guard: selectedGuard,
      identity,
      provider,
      store: selectedStore,
      permitsTwitch,
      exclusive(work) {
        const current = queue.then(async () => {
          const value = await work();
          await afterExclusive();
          return value;
        });
        queue = current.catch(() => undefined);
        return current;
      },
    });
  const auth = makeAuth();
  function grant() {
    const generation = guard.stageGrant();
    store.save(fixturePair, generation, clock.now());
    guard.activate(generation);
    return generation;
  }
  const filesAt = (kind: 'guard' | 'sentinel') => join(dir, `twitch-credential-${kind}.json`);
  return {
    db,
    dir,
    clock,
    guard,
    store,
    provider,
    auth,
    grant,
    filesAt,
    permitsTwitch,
    makeAuth,
    afterExclusive,
  };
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
    f.provider.validate.mockResolvedValue(validatedIdentity);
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
    await expect(getCallback('/oauth/callback')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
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
    ['guard', 'missing'],
    ['sentinel', 'missing'],
    ['guard', 'corrupt'],
    ['sentinel', 'corrupt'],
    ['guard', 'unreadable'],
    ['sentinel', 'unreadable'],
  ] as const)('fails closed with %s %s and a valid ciphertext pair', async (record, damage) => {
    let denyRead = false;
    const fs: GuardFiles = {
      ...durableGuardFiles,
      read(path) {
        if (denyRead && path.endsWith(`-${record}.json`)) {
          throw Object.assign(new Error('fixture read denied'), { code: 'EACCES' });
        }
        return durableGuardFiles.read(path);
      },
    };
    const f = fixture(fs);
    const generation = f.grant();
    if (damage === 'missing') rmSync(f.filesAt(record));
    if (damage === 'corrupt') writeFileSync(f.filesAt(record), 'malformed');
    if (damage === 'unreadable') denyRead = true;
    const fresh = f.makeAuth(new CredentialGuard(f.dir, key, identity, fs));
    expect(f.store.load(generation)).toEqual(fixturePair);
    expect(await fresh.access('reconnect')).toBeUndefined();
    expect(f.provider.validate).not.toHaveBeenCalled();
    expect(f.provider.refresh).not.toHaveBeenCalled();
    if (damage === 'missing') expect(() => readFileSync(f.filesAt(record))).toThrow();
  });

  it('rejects authentic records from different generations and rejects records under the wrong key', async () => {
    const f = fixture();
    const generation = f.grant();
    const previous = readFileSync(f.filesAt('sentinel'));
    f.guard.block();
    writeFileSync(f.filesAt('sentinel'), previous);
    expect(f.store.load(generation)).toEqual(fixturePair);
    expect(
      await f.makeAuth(new CredentialGuard(f.dir, key, identity)).access('reconnect'),
    ).toBeUndefined();
    const wrong = new CredentialGuard(f.dir, Buffer.alloc(32, 8), identity);
    expect(wrong.inspect()).toEqual({ state: 'unverified' });
    expect(await f.makeAuth(wrong).access('reconnect')).toBeUndefined();
    expect(f.provider.validate).not.toHaveBeenCalled();
  });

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
    f.provider.validate.mockResolvedValue(validatedIdentity);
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
    f.provider.validate.mockResolvedValueOnce({
      ...validatedIdentity,
      broadcasterId: 'unrelated-fixture',
    });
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
      const freshGuard = new CredentialGuard(f.dir, key, identity);
      if (failure === 'before write') {
        // No durable evidence changed and no remote action ran. The new
        // instance cannot infer the old process's failed revoke intent.
        expect(freshGuard.inspect().state).toBe('active');
        f.provider.validate.mockResolvedValueOnce(validatedIdentity);
        expect(await f.makeAuth(freshGuard).access('reconnect')).toBe(fixturePair.accessToken);
      } else {
        expect(freshGuard.inspect().state).toBe('unverified');
        expect(await f.makeAuth(freshGuard).access('reconnect')).toBeUndefined();
      }
    },
  );

  it('commits the block before revoke and strips a restored token pair without touching the guard', async () => {
    const f = fixture();
    const generation = f.grant();
    const observed: string[] = [];
    f.provider.revoke.mockImplementation(async () => {
      observed.push(f.guard.inspect().state);
      return false;
    });
    expect(await f.auth.revoke(async () => undefined)).toBe(false);
    expect(f.auth.status).toBe('revocation-pending');
    expect(f.provider.revoke).toHaveBeenCalledOnce();
    expect(observed).toEqual(['blocked']);
    expect(f.guard.inspect().state).toBe('blocked');
    expect(f.store.hasRecord()).toBe(false);
    const blocked = readFileSync(f.filesAt('guard'));
    // Model a database restore of the old grants with the external guard left in place.
    f.store.save(fixturePair, generation, 1_000);
    const reapplyAfterRestore = vi.fn(async () => {
      expect(f.store.hasRecord()).toBe(true);
      return { resumed: 0, completed: 1, failed: [] };
    });
    const clearRestoreMarker = vi.fn(() => {
      expect(f.store.hasRecord()).toBe(false);
      expect(reapplyAfterRestore).toHaveBeenCalledOnce();
    });
    await applyRestoreGate(f.db, { clearRestoreMarker }, { reapplyAfterRestore });
    expect(clearRestoreMarker).toHaveBeenCalledOnce();
    expect(readFileSync(f.filesAt('guard'))).toEqual(blocked);
    expect(await f.auth.access('reconnect')).toBeUndefined();
    expect(f.provider.validate).not.toHaveBeenCalled();
  });

  it('strips restored grants even when guard evidence is absent', async () => {
    const f = fixture();
    f.grant();
    rmSync(f.filesAt('guard'));
    await applyRestoreGate(
      f.db,
      { clearRestoreMarker: vi.fn() },
      {
        reapplyAfterRestore: async () => ({ resumed: 0, completed: 0, failed: [] }),
      },
    );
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
    const observed: Array<{ token: string; state: string }> = [];
    f.provider.revoke.mockImplementationOnce(async (received) => {
      observed.push({ token: received, state: f.guard.inspect().state });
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
    expect(observed).toEqual([{ token: rotated.accessToken, state: 'blocked' }]);
    expect(f.store.hasRecord()).toBe(false);
    expect(f.provider.subscriptionsCleared).toHaveBeenCalledOnce();
  });
});

function getCallback(path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    get({ host: '127.0.0.1', port: 43821, path, headers: { Host: 'localhost:43821' } }, (res) => {
      res.resume();
      res.once('end', () => resolve(res.statusCode ?? 0));
      res.once('error', reject);
    }).once('error', reject);
  });
}

describe('QA-24 corrections', () => {
  it('keeps both the current and reconstructed auth blocked when transport quiesce rejects', async () => {
    const f = fixture();
    f.grant();
    let duringQuiesce: string | undefined;
    expect(
      await f.auth.revoke(async () => {
        duringQuiesce = f.guard.inspect().state;
        throw new Error('fixture quiesce failed');
      }),
    ).toBe(false);
    expect(duringQuiesce).toBe('blocked');
    expect(f.auth.status).toBe('revocation-pending');
    expect(await f.auth.access('reconnect')).toBeUndefined();
    expect(
      await f.makeAuth(new CredentialGuard(f.dir, key, identity)).access('reconnect'),
    ).toBeUndefined();
    expect(f.provider.revoke).not.toHaveBeenCalled();
    expect(f.provider.validate).not.toHaveBeenCalled();
  });

  it.each(['block', 'beginRefresh'] as const)(
    'refuses a valid pair after a child process dies immediately after durable %s',
    async (action) => {
      const f = fixture();
      const generation = f.grant();
      const child = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `import { CredentialGuard } from './src/twitch/credential-guard.ts';
         const guard = new CredentialGuard(process.env.FIXTURE_GUARD_DIR, Buffer.alloc(32, 7), { clientId: 'fixture-app', broadcasterId: 'fixture-broadcaster' });
         guard[${JSON.stringify(action)}](process.env.FIXTURE_GENERATION);
         process.kill(process.pid, 'SIGKILL');`,
        ],
        {
          env: { ...process.env, FIXTURE_GUARD_DIR: f.dir, FIXTURE_GENERATION: generation },
          timeout: 5000,
        },
      );
      expect(child.signal, child.stderr?.toString()).toBe('SIGKILL');
      const rebuiltGuard = new CredentialGuard(f.dir, key, identity);
      expect(rebuiltGuard.inspect().state).toBe(action === 'block' ? 'blocked' : 'refreshing');
      expect(f.store.load(generation)).toEqual(fixturePair);
      expect(await f.makeAuth(rebuiltGuard).access('reconnect')).toBeUndefined();
      expect(f.provider.validate).not.toHaveBeenCalled();
      expect(f.provider.refresh).not.toHaveBeenCalled();
    },
  );

  it('persists terminal refresh failure and never tries the spent pair again after restart', async () => {
    const f = fixture();
    const generation = f.grant();
    f.provider.refresh.mockRejectedValueOnce(new Error('fixture invalid grant'));
    expect(await f.auth.access('unauthorized')).toBeUndefined();
    const rebuilt = new CredentialGuard(f.dir, key, identity);
    expect(rebuilt.inspect()).toEqual({ state: 'reauthorize', generation });
    const fresh = f.makeAuth(rebuilt);
    expect(await fresh.access('reconnect')).toBeUndefined();
    expect(fresh.status).toBe('reauthorize');
    expect(f.provider.refresh).toHaveBeenCalledOnce();
    expect(f.provider.validate).not.toHaveBeenCalled();
  });

  it('backs off a definitively unspent refresh and can retry later', async () => {
    const f = fixture();
    const generation = f.grant();
    f.provider.refresh
      .mockRejectedValueOnce(new RefreshNotConsumed())
      .mockResolvedValueOnce(rotated);
    f.provider.validate.mockResolvedValue(validatedIdentity);
    expect(await f.auth.access('unauthorized')).toBeUndefined();
    expect(f.auth.status).toBe('retry-later');
    expect(new CredentialGuard(f.dir, key, identity).inspect()).toEqual({
      state: 'active',
      generation,
    });
    expect(await f.auth.access('unauthorized')).toBeUndefined();
    expect(f.provider.refresh).toHaveBeenCalledOnce();
    f.clock.now.mockReturnValue(31_000);
    expect(await f.auth.access('unauthorized')).toBe(rotated.accessToken);
    expect(f.provider.refresh).toHaveBeenCalledTimes(2);
  });

  it.each(['missing', 'extra'] as const)(
    'rejects %s scope evidence on validation before exposing a token',
    async (kind) => {
      const f = fixture();
      f.grant();
      f.provider.validate.mockResolvedValueOnce(
        kind === 'missing' ? identity : { ...identity, scopes: ['chat:read'] },
      );
      expect(await f.auth.access('reconnect')).toBeUndefined();
      expect(f.guard.inspect().state).toBe('reauthorize');
      expect(f.provider.refresh).not.toHaveBeenCalled();
    },
  );

  it('rejects a refresh pair with additional scopes and leaves the previous row fenced', async () => {
    const f = fixture();
    const generation = f.grant();
    f.provider.refresh.mockResolvedValueOnce({ ...rotated, scopes: ['chat:read'] });
    expect(await f.auth.access('unauthorized')).toBeUndefined();
    expect(f.store.load(generation)).toEqual(fixturePair);
    expect(f.guard.inspect().state).toBe('reauthorize');
    expect(f.provider.validate).not.toHaveBeenCalled();
  });

  it('rejects an OAuth exchange with additional scopes and shuts down the local listener', async () => {
    const f = fixture();
    f.provider.exchange.mockResolvedValueOnce({ ...fixturePair, scopes: ['chat:read'] });
    let response: Promise<number> | undefined;
    await expect(
      f.auth.authorize((url) => {
        const state = new URL(url).searchParams.get('state');
        response = getCallback(`/oauth/callback?code=fixture-code&state=${state}`);
      }, 'initial'),
    ).rejects.toThrow('requires owner attention');
    expect(await response).toBe(200);
    expect(f.provider.validate).not.toHaveBeenCalled();
    expect(f.store.hasRecord()).toBe(false);
    await expect(getCallback('/oauth/callback')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('uses fresh state, then closes a rejected callback and an unanswered attempt at its timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const clock = { now: () => 1_000 };
    let observed: string | undefined;
    let firstResponse: Promise<number> | undefined;
    const rejected = listenForOAuth(clock, identity.clientId, (url) => {
      observed = new URL(url).searchParams.get('state') ?? undefined;
      firstResponse = getCallback('/oauth/callback?code=fixture-code&state=wrong');
    });
    await expect(rejected).rejects.toThrow('did not complete');
    expect(await firstResponse).toBe(400);
    await expect(getCallback('/oauth/callback')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    let notify!: (url: string) => void;
    const listening = new Promise<string>((resolve) => {
      notify = resolve;
    });
    const timeout = listenForOAuth(clock, identity.clientId, notify);
    const capture = expect(timeout).rejects.toThrow('did not complete');
    const url = await listening;
    expect(new URL(url).searchParams.get('state')).not.toBe(observed);
    await vi.advanceTimersByTimeAsync(300_000);
    await capture;
    await expect(getCallback('/oauth/callback')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('refuses both keys after rotation is interrupted between authenticated records', async () => {
    const f = fixture();
    f.grant();
    const next = Buffer.alloc(32, 8);
    const nextGuard = new CredentialGuard(f.dir, next, identity, {
      ...durableGuardFiles,
      durableReplace(dir, name, value) {
        if (name.includes('sentinel'))
          throw new Error('fixture interruption between rotation writes');
        durableGuardFiles.durableReplace(dir, name, value);
      },
    });
    await expect(
      f.auth.rotate(new TokenCipher('next-fixture-key', next, identity), nextGuard),
    ).rejects.toThrow('owner recovery');
    for (const material of [key, next]) {
      const rebuilt = new CredentialGuard(f.dir, material, identity);
      expect(rebuilt.inspect().state).toBe('unverified');
      expect(await f.makeAuth(rebuilt).access('reconnect')).toBeUndefined();
    }
    expect(f.provider.validate).not.toHaveBeenCalled();
  });

  it('leaves the restore marker standing if replay or clearing restored tokens fails', async () => {
    const f = fixture();
    f.grant();
    const clearRestoreMarker = vi.fn();
    await expect(
      applyRestoreGate(
        f.db,
        { clearRestoreMarker },
        {
          reapplyAfterRestore: async () => ({
            resumed: 0,
            completed: 0,
            failed: [{ hash: 'fixture', error: 'failed' }],
          }),
        },
      ),
    ).rejects.toThrow('refusing to start');
    expect(f.store.hasRecord()).toBe(true);
    expect(clearRestoreMarker).not.toHaveBeenCalled();
    f.db.exec(
      "CREATE TRIGGER fixture_no_token_clear BEFORE DELETE ON twitch_tokens BEGIN SELECT RAISE(ABORT, 'fixture'); END",
    );
    await expect(
      applyRestoreGate(
        f.db,
        { clearRestoreMarker },
        {
          reapplyAfterRestore: async () => ({ resumed: 0, completed: 1, failed: [] }),
        },
      ),
    ).rejects.toThrow('fixture');
    expect(f.store.hasRecord()).toBe(true);
    expect(clearRestoreMarker).not.toHaveBeenCalled();
  });
});

function holdValidation() {
  let entered!: (signal: AbortSignal) => void;
  let release!: (value: typeof validatedIdentity) => void;
  const signal = new Promise<AbortSignal>((resolve) => {
    entered = resolve;
  });
  const response = new Promise<typeof validatedIdentity>((resolve) => {
    release = resolve;
  });
  return {
    signal,
    release: () => release(validatedIdentity),
    validate: (_access: string, cancel: AbortSignal) => {
      entered(cancel);
      return response;
    },
  };
}

describe('QA-24-07 through QA-24-09', () => {
  it.each(['reconnect', 'refresh'] as const)(
    'withholds a token expiring during %s validation',
    async (mode) => {
      const f = fixture();
      f.grant();
      f.provider.refresh.mockResolvedValue(rotated);
      const validation = holdValidation();
      f.provider.validate.mockImplementation(validation.validate);
      const access = f.auth.access(mode === 'refresh' ? 'unauthorized' : 'reconnect');
      await validation.signal;
      f.clock.now.mockReturnValue(mode === 'refresh' ? rotated.expiresAt : fixturePair.expiresAt);
      validation.release();
      expect(await access).toBeUndefined();
      expect(f.auth.status).toBe('expired');
      expect(f.provider.validate).toHaveBeenCalledOnce();
      expect(f.provider.refresh).toHaveBeenCalledTimes(mode === 'refresh' ? 1 : 0);
    },
  );

  it('rechecks expiry when shared waiters resume after validation has already finished', async () => {
    const f = fixture();
    f.grant();
    f.provider.validate.mockResolvedValue(validatedIdentity);
    let entered!: () => void;
    let release!: () => void;
    const completed = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.afterExclusive.mockImplementationOnce(async () => {
      entered();
      await wait;
    });
    const original = f.auth.access('reconnect');
    const joiner = f.auth.access('periodic', new AbortController().signal);
    await completed;
    expect(f.auth.status).toBe('ready');
    f.clock.now.mockReturnValue(fixturePair.expiresAt + 1);
    release();
    expect(await Promise.all([original, joiner])).toEqual([undefined, undefined]);
    expect(f.provider.validate).toHaveBeenCalledOnce();
  });

  it.each(['initiator', 'joiner'] as const)(
    'cancels the %s without canceling another caller',
    async (leave) => {
      const f = fixture();
      f.grant();
      const validation = holdValidation();
      f.provider.validate.mockImplementation(validation.validate);
      const initiator = new AbortController();
      const joiner = new AbortController();
      const first = f.auth.access('reconnect', initiator.signal);
      const providerSignal = await validation.signal;
      const second = f.auth.access('reconnect', joiner.signal);
      const [abandoned, survivor, controller] =
        leave === 'initiator' ? [first, second, initiator] : [second, first, joiner];
      controller.abort();
      expect(await abandoned).toBeUndefined();
      expect(providerSignal.aborted).toBe(false);
      validation.release();
      expect(await survivor).toBe(fixturePair.accessToken);
      expect(f.provider.validate).toHaveBeenCalledOnce();
    },
  );

  it('aborts provider work once every caller has left and never delivers its late result', async () => {
    const f = fixture();
    f.grant();
    const validation = holdValidation();
    f.provider.validate.mockImplementation(validation.validate);
    const only = new AbortController();
    const request = f.auth.access('reconnect', only.signal);
    const providerSignal = await validation.signal;
    only.abort();
    expect(await request).toBeUndefined();
    expect(providerSignal.aborted).toBe(true);
    validation.release();
  });

  it('does not start a deferred 401 refresh for a canceled joiner', async () => {
    const f = fixture();
    f.grant();
    const validation = holdValidation();
    f.provider.validate.mockImplementation(validation.validate);
    const pending = f.auth.access('reconnect');
    await validation.signal;
    const joiner = new AbortController();
    const refresh = f.auth.access('unauthorized', joiner.signal);
    joiner.abort();
    expect(await refresh).toBeUndefined();
    validation.release();
    expect(await pending).toBe(fixturePair.accessToken);
    expect(f.provider.refresh).not.toHaveBeenCalled();
  });

  it('completes rotation when a notification supersedes the poll that triggered refresh', async () => {
    const f = fixture();
    const generation = f.grant();
    // Background poll: Helix rejects the current token with 401, which
    // starts a credential rotation that stays in flight until released.
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => (releaseRefresh = resolve));
    let refreshSignal: AbortSignal | undefined;
    f.provider.refresh.mockImplementation(async (_token, signal) => {
      refreshSignal = signal;
      await refreshGate;
      return rotated;
    });
    f.provider.validate.mockResolvedValue(validatedIdentity);
    const helixCalls: string[] = [];
    const helix = new HelixClient(
      identity.broadcasterId,
      {
        getStreams: async (_broadcaster, token) => {
          helixCalls.push(token);
          throw new HelixUnauthorizedError();
        },
        getVideos: async () => ({ data: [] }),
      },
      (signal) => f.auth.access('periodic', signal),
      () => true,
      (signal) => f.auth.access('unauthorized', signal),
    );
    const poll = new AbortController();
    const observation = helix.getStreams(poll.signal);
    await vi.waitFor(() => expect(f.provider.refresh).toHaveBeenCalledOnce());
    expect(f.guard.inspect()).toMatchObject({ state: 'refreshing', generation });

    // A notification supersedes the background poll mid-rotation. The
    // canceled observation exits without credentials or a Helix retry,
    // and must not abort the already-started rotation.
    poll.abort();
    await expect(observation).rejects.toThrow();
    expect(refreshSignal!.aborted).toBe(false);
    expect(helixCalls).toEqual([fixturePair.accessToken]);

    // Rotation completes safely: replacement persisted, guard active,
    // and subsequent authorized access uses the replacement token.
    releaseRefresh();
    await vi.waitFor(() =>
      expect(f.guard.inspect()).toMatchObject({ state: 'active', generation }),
    );
    expect(f.store.load(generation)).toMatchObject({ accessToken: rotated.accessToken });
    expect(await f.auth.access('periodic')).toBe(rotated.accessToken);
    expect(f.provider.refresh).toHaveBeenCalledOnce();
  });

  it('delayed 401 for a replaced token returns the replacement without rotating again', async () => {
    const f = fixture();
    f.grant();
    f.provider.refresh.mockResolvedValue(rotated);
    f.provider.validate.mockResolvedValue(validatedIdentity);
    // First 401 rotates fixturePair -> rotated.
    expect(await f.auth.access('unauthorized', undefined, fixturePair.accessToken)).toBe(
      rotated.accessToken,
    );
    expect(f.provider.refresh).toHaveBeenCalledOnce();
    // A delayed 401 naming the old token must not rotate the replacement.
    expect(await f.auth.access('unauthorized', undefined, fixturePair.accessToken)).toBe(
      rotated.accessToken,
    );
    expect(f.provider.refresh).toHaveBeenCalledOnce();
  });

  it('shutdown drain commits an owned rotation without delivering credentials', async () => {
    const f = fixture();
    const generation = f.grant();
    let shuttingDown = false;
    const auth = new TwitchAuth({
      clock: f.clock,
      guard: f.guard,
      identity,
      provider: f.provider,
      store: f.store,
      permitsTwitch: () => !shuttingDown,
      permitsRotationCommit: () => true,
      exclusive: (work) => work(),
    });
    let releaseRefresh!: () => void;
    const gate = new Promise<void>((resolve) => (releaseRefresh = resolve));
    f.provider.refresh.mockImplementation(async () => {
      await gate;
      return rotated;
    });
    f.provider.validate.mockResolvedValue(validatedIdentity);
    const request = auth.access('unauthorized', undefined, fixturePair.accessToken);
    await vi.waitFor(() => expect(f.provider.refresh).toHaveBeenCalledOnce());
    expect(f.guard.inspect()).toMatchObject({ state: 'refreshing', generation });
    // Orderly shutdown begins mid-rotation: new work/delivery banned,
    // but the owned rotation may commit and drain() awaits it.
    shuttingDown = true;
    const drained = auth.drain();
    releaseRefresh();
    await drained;
    expect(await request).toBeUndefined();
    expect(f.guard.inspect()).toMatchObject({ state: 'active', generation });
    expect(f.store.load(generation)).toMatchObject({ accessToken: rotated.accessToken });
  });

  it('keeps the local pair deleted and the same block after failed subscription cleanup', async () => {
    const f = fixture();
    f.grant();
    f.provider.revoke.mockResolvedValueOnce(true);
    f.provider.subscriptionsCleared.mockResolvedValueOnce(false);
    expect(await f.auth.revoke(async () => undefined)).toBe(false);
    expect(f.auth.status).toBe('revocation-pending');
    const blocked = f.guard.inspect();
    expect(blocked.state).toBe('blocked');
    expect(f.store.hasRecord()).toBe(false);
    const freshGuard = new CredentialGuard(f.dir, key, identity);
    const fresh = f.makeAuth(freshGuard);
    expect(await fresh.access('reconnect')).toBeUndefined();
    expect(await fresh.revoke(async () => undefined)).toBe(false);
    expect(freshGuard.inspect()).toEqual(blocked);
    expect(f.store.hasRecord()).toBe(false);
    expect(f.provider.revoke).toHaveBeenCalledOnce();
    expect(f.provider.subscriptionsCleared).toHaveBeenCalledOnce();
  });
});
