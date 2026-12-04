import type { Clock } from '../core/clock.js';
import { CredentialGuard } from './credential-guard.js';
import { TWITCH_REDIRECT, listenForOAuth } from './oauth-loopback.js';
import {
  TwitchTokenStore,
  TokenCipher,
  validateTokenPair,
  type TokenPair,
  type TwitchIdentity,
} from './token-store.js';

/** Slice 1 accepts only explicitly simulated Twitch provider boundaries. */
export interface SimulatedOAuthProvider {
  readonly simulated: true;
  exchange(request: { code: string; verifier: string; redirectUri: string }): Promise<unknown>;
  validate(accessToken: string): Promise<{ clientId: string; broadcasterId: string } | null>;
  refresh(refreshToken: string): Promise<unknown>;
  revoke(accessToken: string): Promise<boolean>;
  subscriptionsCleared(): Promise<boolean>;
}

export type AuthStatus =
  | 'disabled'
  | 'guard-blocked'
  | 'reauthorize'
  | 'ready'
  | 'validating'
  | 'refreshing'
  | 'revocation-pending';

interface AuthOptions {
  clock: Clock;
  identity: TwitchIdentity;
  guard: CredentialGuard;
  store: TwitchTokenStore;
  provider: SimulatedOAuthProvider;
  /** Shared exclusion with any setup, restore, or purge entry point. */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  /** Restore, purge and application ownership checks must fail closed. */
  permitsTwitch(): boolean;
}

const hour = 60 * 60_000;
const refreshLead = 60_000;

/** OAuth lifecycle for simulation, with durable credentials and secret-free state only. */
export class TwitchAuth {
  private pending: Promise<string | undefined> | undefined;
  private pendingReason: 'reconnect' | 'periodic' | 'unauthorized' | undefined;
  private validUntil = 0;
  private generation: string | undefined;
  private phase: AuthStatus = 'disabled';
  private revoking = false;
  private revocationFailed = false;
  private reauthorizationRequired = false;

  constructor(private readonly options: AuthOptions) {
    if (options.provider.simulated !== true)
      throw new Error('Only simulated Twitch OAuth is enabled');
  }

  /** Safe for status rendering. */
  get status(): AuthStatus {
    return this.phase;
  }

  /**
   * Authorize through a local setup session and a simulated provider. Recovery from
   * ambiguous evidence requires a separately verified owner action.
   */
  async authorize(
    present: (url: string) => void,
    mode: 'initial' | 'owner-recovery',
  ): Promise<void> {
    try {
      await this.options.exclusive(async () => {
        const { clock, identity, guard, provider, store } = this.options;
        if (!this.allowed()) throw new Error();
        const current = guard.inspect();
        if (mode === 'initial' && (current.state !== 'missing' || store.hasRecord()))
          throw new Error();
        const generation = guard.stageGrant();
        this.validUntil = 0;
        this.phase = 'guard-blocked';
        const staged = () => {
          const record = guard.inspect();
          return this.allowed() && record.state === 'blocked' && record.generation === generation;
        };
        const code = await listenForOAuth(clock, identity.clientId, present);
        if (!staged() || code.redirectUri !== TWITCH_REDIRECT) throw new Error();
        const pair = validateTokenPair(await provider.exchange(code));
        if (!staged() || !(await this.matches(pair)) || !staged()) throw new Error();
        store.save(pair, generation, clock.now());
        guard.activate(generation);
        this.generation = generation;
        this.validUntil = clock.now() + hour;
        this.reauthorizationRequired = false;
        this.revocationFailed = false;
        this.phase = 'ready';
      });
    } catch {
      this.validUntil = 0;
      this.phase = 'reauthorize';
      throw new Error('Twitch setup requires owner attention');
    }
  }

  /**
   * Startup/reconnect validate explicitly. Concurrent periodic/401 callers share
   * one validation/refresh operation instead of spending the same refresh token.
   */
  access(reason: 'reconnect' | 'periodic' | 'unauthorized'): Promise<string | undefined> {
    if (this.revoking) return Promise.resolve(undefined);
    if (this.pending !== undefined) {
      const inFlight = this.pending;
      if (
        reason === 'periodic' ||
        this.pendingReason === reason ||
        this.pendingReason === 'unauthorized'
      )
        return inFlight;
      return inFlight.then((result) =>
        result === undefined
          ? undefined
          : this.access(reason === 'unauthorized' ? 'unauthorized' : 'reconnect'),
      );
    }
    const pending = this.options
      .exclusive(() => this.readOrRefresh(reason))
      .catch(() => {
        this.phase = 'reauthorize';
        this.validUntil = 0;
        this.reauthorizationRequired = true;
        return undefined;
      });
    this.pending = pending;
    this.pendingReason = reason;
    void pending.then(() => {
      if (this.pending === pending) {
        this.pending = undefined;
        this.pendingReason = undefined;
      }
    });
    return pending;
  }

  private allowed(): boolean {
    return !this.revoking && this.options.permitsTwitch() === true;
  }

  private async matches(pair: TokenPair): Promise<boolean> {
    if (!this.allowed() || pair.expiresAt <= this.options.clock.now()) return false;
    const result = await this.options.provider.validate(pair.accessToken);
    return (
      this.allowed() &&
      result?.clientId === this.options.identity.clientId &&
      result?.broadcasterId === this.options.identity.broadcasterId
    );
  }

  private stillActive(generation: string, drainingRefresh = false): boolean {
    const state = this.options.guard.inspect();
    return (
      this.options.permitsTwitch() === true &&
      (!this.revoking || drainingRefresh) &&
      state.state === 'active' &&
      state.generation === generation
    );
  }

  private async readOrRefresh(
    reason: 'reconnect' | 'periodic' | 'unauthorized',
  ): Promise<string | undefined> {
    const { clock, guard, store, provider } = this.options;
    const grant = guard.inspect();
    if (!this.allowed() || grant.state !== 'active') {
      this.phase = this.revocationFailed ? 'revocation-pending' : 'guard-blocked';
      this.validUntil = 0;
      return undefined;
    }
    const pair = store.load(grant.generation);
    if (pair === undefined || this.reauthorizationRequired) {
      this.phase = 'reauthorize';
      return undefined;
    }
    const now = clock.now();
    let needsRefresh = reason === 'unauthorized' || pair.expiresAt - now <= refreshLead;
    if (
      !needsRefresh &&
      (reason === 'reconnect' || this.generation !== grant.generation || now >= this.validUntil)
    ) {
      this.phase = 'validating';
      needsRefresh = !(await this.matches(pair));
    }
    if (!this.stillActive(grant.generation)) {
      this.phase = 'guard-blocked';
      return undefined;
    }
    let current = pair;
    if (needsRefresh) {
      this.phase = 'refreshing';
      current = validateTokenPair(await provider.refresh(pair.refreshToken));
      if (!this.stillActive(grant.generation, true)) return undefined;
      // A refresh already in flight may rotate the provider pair while revoke
      // drains it. Persist under the shared exclusion so revoke targets the
      // current pair, but never hand it to another Twitch caller.
      store.save(current, grant.generation, clock.now());
      if (this.revoking) return undefined;
      if (!(await this.matches(current)) || !this.stillActive(grant.generation)) throw new Error();
    }
    if (needsRefresh || this.phase === 'validating') this.validUntil = clock.now() + hour;
    this.generation = grant.generation;
    this.phase = 'ready';
    return current.accessToken;
  }

  /** Re-encrypt the pair and reauthenticate the guard before retiring the previous key. */
  async rotate(cipher: TokenCipher, nextGuard: CredentialGuard): Promise<void> {
    await this.options.exclusive(async () => {
      const { guard, clock, store } = this.options;
      const grant = guard.inspect();
      if (!this.allowed() || grant.state !== 'active')
        throw new Error('Twitch rotation is blocked');
      store.rotate(cipher, grant.generation, clock.now());
      try {
        nextGuard.reauthenticate(guard, grant.generation);
        this.options.guard = nextGuard;
      } catch {
        this.reauthorizationRequired = true;
        this.phase = 'guard-blocked';
        throw new Error('Twitch key rotation requires owner recovery');
      }
    });
  }

  /** Drain provider work, commit the durable block, then revoke. Failure leaves Twitch blocked. */
  async revoke(quiesce: () => Promise<void>): Promise<boolean> {
    if (this.revoking) return false;
    this.revoking = true;
    this.validUntil = 0;
    this.phase = 'revocation-pending';
    try {
      await quiesce();
      const cleared = await this.options.exclusive(async () => {
        const { guard, store, provider } = this.options;
        if (!this.options.permitsTwitch()) throw new Error();
        const grant = guard.inspect();
        let pair: TokenPair | undefined;
        if (grant.state === 'active') {
          try {
            pair = store.load(grant.generation);
          } catch {
            /* Still block and clear locally. */
          }
        }
        guard.block();
        try {
          if (grant.state !== 'active' || pair === undefined) return false;
          return (
            (await provider.revoke(pair.accessToken)) &&
            this.options.permitsTwitch() === true &&
            (await provider.subscriptionsCleared())
          );
        } finally {
          store.clear();
        }
      });
      this.revocationFailed = !cleared;
      this.phase = cleared ? 'reauthorize' : 'revocation-pending';
      return cleared;
    } catch {
      this.revocationFailed = true;
      return false;
    } finally {
      this.revoking = false;
    }
  }
}
