import { z } from 'zod';
import type { Clock } from '../core/clock.js';
import { CredentialGuard } from './credential-guard.js';
import { TWITCH_REDIRECT, listenForOAuth } from './oauth-loopback.js';
import { runTwitchOperation } from './operation.js';
import {
  TwitchTokenStore,
  TokenCipher,
  validateTokenPair,
  type TokenPair,
  type TwitchIdentity,
} from './token-store.js';

/** OAuth provider transport port. Production adapter: oauth-adapter.ts. */
export interface OAuthProvider {
  exchange(
    request: { code: string; verifier: string; redirectUri: string },
    signal: AbortSignal,
  ): Promise<unknown>;
  validate(accessToken: string, signal: AbortSignal): Promise<unknown>;
  refresh(refreshToken: string, signal: AbortSignal): Promise<unknown>;
  revoke(accessToken: string, signal: AbortSignal): Promise<boolean>;
  subscriptionsCleared(signal: AbortSignal): Promise<boolean>;
}

/** Only use when the provider definitively did not consume or replace the refresh token. */
export class RefreshNotConsumed extends Error {
  constructor() {
    super('Provider confirmed refresh was not consumed');
  }
}

class InvalidValidation extends Error {}
const validationSchema = z.object({
  clientId: z.string().min(1),
  broadcasterId: z.string().min(1),
  scopes: z.array(z.string()).length(0),
});

export type AuthStatus =
  | 'disabled'
  | 'guard-blocked'
  | 'reauthorize'
  | 'ready'
  | 'expired'
  | 'validating'
  | 'refreshing'
  | 'retry-later'
  | 'revocation-pending';

interface AuthOptions {
  clock: Clock;
  identity: TwitchIdentity;
  guard: CredentialGuard;
  store: TwitchTokenStore;
  provider: OAuthProvider;
  /** Shared exclusion with any setup, restore, or purge entry point. */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  /** Restore, purge and application ownership checks must fail closed. */
  permitsTwitch(): boolean;
  /**
   * Commit permission for an already-started rotation, distinct from
   * the new-work/delivery ban in permitsTwitch: during orderly
   * shutdown (ownership still held, restore/purge fences passing) an
   * owned rotation may persist its replacement and finish the guard,
   * but no credential is delivered to callers. Defaults to
   * permitsTwitch.
   */
  permitsRotationCommit?(): boolean;
}

type AccessReason = 'reconnect' | 'periodic' | 'unauthorized';
type AccessCandidate = Pick<TokenPair, 'accessToken' | 'expiresAt'> & { generation: string };
interface PendingAccess {
  reason: AccessReason;
  controller: AbortController;
  result: Promise<AccessCandidate | undefined>;
  waiters: number;
  /**
   * Set once credential rotation has durably begun (guard `refreshing`).
   * From that point caller cancellation must not abort the shared work:
   * the provider may already have consumed the refresh token, so
   * abandoning the exchange would strand the grant. Canceled callers
   * still exit without credentials; rotation completes under its
   * existing provider deadline and persists the replacement.
   */
  rotationStarted: boolean;
}
const hour = 60 * 60_000;
const refreshLead = 60_000;
const providerDeadline = 10_000;
const retryDelay = 30_000;

/** OAuth lifecycle with durable credentials and secret-free state only. */
export class TwitchAuth {
  private pending: PendingAccess | undefined;
  private validUntil = 0;
  private retryAfter = 0;
  private generation: string | undefined;
  private phase: AuthStatus = 'disabled';
  private revoking = false;
  private revokeRequiresOwner = false;

  constructor(private readonly options: AuthOptions) {}

  /** Safe for status rendering. */
  get status(): AuthStatus {
    return this.phase;
  }

  /**
   * Authorize through a local setup session and the provider transport. Recovery from
   * ambiguous evidence requires a separately verified owner action.
   */
  async authorize(
    present: (url: string) => void,
    mode: 'initial' | 'owner-recovery',
  ): Promise<void> {
    try {
      await this.options.exclusive(async () => {
        const { clock, identity, guard, provider, store } = this.options;
        if (this.revoking || !this.options.permitsTwitch()) throw new Error();
        const current = guard.inspect();
        if (
          mode === 'initial' &&
          (current.state !== 'missing' || store.hasRecord() || this.revokeRequiresOwner)
        )
          throw new Error();
        const generation = guard.stageGrant();
        this.validUntil = 0;
        this.phase = 'guard-blocked';
        const staged = () => {
          const record = guard.inspect();
          return (
            !this.revoking &&
            this.options.permitsTwitch() &&
            record.state === 'blocked' &&
            record.generation === generation
          );
        };
        const code = await listenForOAuth(clock, identity.clientId, present);
        if (!staged() || code.redirectUri !== TWITCH_REDIRECT) throw new Error();
        const pair = validateTokenPair(
          await runTwitchOperation((signal) => provider.exchange(code, signal), providerDeadline),
        );
        if (!staged() || !(await this.matches(pair)) || !staged() || pair.expiresAt <= clock.now())
          throw new Error();
        store.save(pair, generation, clock.now());
        guard.activate(generation);
        this.generation = generation;
        this.validUntil = clock.now() + hour;
        this.retryAfter = 0;
        this.revokeRequiresOwner = false;
        this.phase = 'ready';
      });
    } catch {
      this.validUntil = 0;
      this.phase = 'reauthorize';
      throw new Error('Twitch setup requires owner attention');
    }
  }

  /** Reconnect validates explicitly. Shared provider work has caller-specific delivery. */
  async access(
    reason: AccessReason,
    signal?: AbortSignal,
    rejectedToken?: string,
  ): Promise<string | undefined> {
    if (signal?.aborted || this.revoking || this.revokeRequiresOwner) return undefined;
    const existing = this.pending;
    const pending =
      existing === undefined || existing.controller.signal.aborted
        ? this.startAccess(reason, rejectedToken)
        : existing;
    const candidate = await this.waitForAccess(pending, signal);
    if (candidate === undefined || !this.allowed(signal)) return undefined;

    if (reason !== 'periodic' && pending.reason !== reason && pending.reason !== 'unauthorized') {
      return this.access(reason, signal, rejectedToken);
    }
    const grant = this.options.guard.inspect();
    if (
      grant.state !== 'active' ||
      grant.generation !== candidate.generation ||
      !this.allowed(signal)
    ) {
      return undefined;
    }
    // The provider operation may have finished earlier than this caller's
    // continuation. Recheck expiry at the last point before delivery.
    if (candidate.expiresAt <= this.options.clock.now()) return undefined;
    return candidate.accessToken;
  }

  private startAccess(reason: AccessReason, rejectedToken?: string): PendingAccess {
    const controller = new AbortController();
    const pending: PendingAccess = {
      reason,
      controller,
      // Assigned below; the exclusive callback runs after construction
      // because the executor queues it behind current work.
      result: Promise.resolve(undefined),
      waiters: 0,
      rotationStarted: false,
    };
    pending.result = this.options
      .exclusive(() =>
        this.readOrRefresh(
          reason,
          controller.signal,
          () => {
            pending.rotationStarted = true;
          },
          rejectedToken,
        ),
      )
      .catch(() => {
        this.validUntil = 0;
        this.phase = 'reauthorize';
        return undefined;
      });
    this.pending = pending;
    void pending.result.then(() => {
      if (this.pending === pending) this.pending = undefined;
    });
    return pending;
  }

  private async waitForAccess(
    pending: PendingAccess,
    signal?: AbortSignal,
  ): Promise<AccessCandidate | undefined> {
    if (signal?.aborted) return undefined;
    pending.waiters += 1;
    let cancel: (() => void) | undefined;
    try {
      if (signal === undefined) return await pending.result;
      return await new Promise<AccessCandidate | undefined>((resolve) => {
        cancel = () => resolve(undefined);
        signal.addEventListener('abort', cancel, { once: true });
        void pending.result.then(resolve);
      });
    } finally {
      if (cancel !== undefined) signal?.removeEventListener('abort', cancel);
      pending.waiters -= 1;
      // One cancellation must not interrupt another caller. If everyone
      // leaves before rotation begins, cancel the provider work so an
      // abandoned queued caller never initiates an unnecessary refresh.
      // Once rotation has started it is no longer caller-owned: it runs
      // to its provider deadline and persists the replacement, while
      // canceled callers have already exited without credentials.
      if (pending.waiters === 0 && this.pending === pending && !pending.rotationStarted)
        pending.controller.abort();
    }
  }

  private allowed(signal?: AbortSignal): boolean {
    return (
      !signal?.aborted &&
      !this.revoking &&
      !this.revokeRequiresOwner &&
      this.options.permitsTwitch() === true
    );
  }

  /**
   * Whether an owned, already-started rotation may commit. Excludes the
   * shutdown new-work ban; ownership/restore/purge fences still apply
   * through the callback. Revocation is handled by the caller branch.
   */
  private commitAllowed(cancel?: AbortSignal): boolean {
    const permit = this.options.permitsRotationCommit ?? this.options.permitsTwitch;
    return !cancel?.aborted && permit() === true;
  }

  /**
   * Drain in-flight credential work (bounded by existing provider
   * deadlines) so shutdown can release locks/close the DB only after
   * an owned rotation has committed or failed closed.
   */
  async drain(): Promise<void> {
    await this.pending?.result.catch(() => undefined);
  }

  private async matches(pair: TokenPair, cancel?: AbortSignal): Promise<boolean> {
    const { clock, identity, provider } = this.options;
    if (pair.expiresAt <= clock.now()) return false;
    const raw = await runTwitchOperation(
      (signal) => provider.validate(pair.accessToken, signal),
      providerDeadline,
      cancel,
    );
    if (raw === null) return false;
    const parsed = validationSchema.safeParse(raw);
    if (!parsed.success) throw new InvalidValidation();
    return (
      parsed.data.clientId === identity.clientId &&
      parsed.data.broadcasterId === identity.broadcasterId
    );
  }

  private defer(): undefined {
    this.validUntil = 0;
    this.retryAfter = this.options.clock.now() + retryDelay;
    this.phase = 'retry-later';
    return undefined;
  }

  private async readOrRefresh(
    reason: AccessReason,
    cancel?: AbortSignal,
    onRotationStarted?: () => void,
    rejectedToken?: string,
  ): Promise<AccessCandidate | undefined> {
    const { clock, guard, store } = this.options;
    const grant = guard.inspect();
    if (!this.allowed(cancel) || grant.state !== 'active') {
      this.phase =
        this.revokeRequiresOwner || this.revoking
          ? 'revocation-pending'
          : grant.state === 'reauthorize' || grant.state === 'refreshing'
            ? 'reauthorize'
            : 'guard-blocked';
      this.validUntil = 0;
      return undefined;
    }
    const now = clock.now();
    if (now < this.retryAfter) return undefined;
    const generation = grant.generation;
    const pair = store.load(generation);
    if (pair === undefined) {
      this.phase = 'reauthorize';
      return undefined;
    }
    // A delayed 401 for an already-replaced token must not rotate the
    // replacement: fall through to normal validation/delivery instead.
    const rejectedCurrent =
      reason !== 'unauthorized' ||
      rejectedToken === undefined ||
      pair.accessToken === rejectedToken;
    const mustRefresh =
      (reason === 'unauthorized' && rejectedCurrent) || pair.expiresAt - now <= refreshLead;
    if (mustRefresh) return this.refresh(pair, generation, cancel, onRotationStarted);
    if (reason === 'reconnect' || this.generation !== generation || now >= this.validUntil) {
      this.phase = 'validating';
      let valid: boolean;
      try {
        valid = await this.matches(pair, cancel);
      } catch (error) {
        if (!(error instanceof InvalidValidation)) return this.defer();
        guard.requireReauthorization(generation, 'active');
        this.phase = 'reauthorize';
        return undefined;
      }
      if (!this.allowed(cancel)) return undefined;
      if (!valid) return this.refresh(pair, generation, cancel, onRotationStarted);
      this.validUntil = clock.now() + hour;
    }
    const current = guard.inspect();
    if (!this.allowed(cancel) || current.state !== 'active' || current.generation !== generation)
      return undefined;
    return this.readyCandidate(pair, generation);
  }

  private async refresh(
    pair: TokenPair,
    generation: string,
    cancel?: AbortSignal,
    onRotationStarted?: () => void,
  ): Promise<AccessCandidate | undefined> {
    const { clock, guard, store, provider } = this.options;
    if (!this.allowed(cancel)) return undefined;
    // Point of no return: mark rotation before the durable guard
    // transition so a caller canceling in this window cannot abort the
    // shared work and strand a possibly-consumed refresh token.
    onRotationStarted?.();
    guard.beginRefresh(generation);
    this.phase = 'refreshing';
    let replacement: TokenPair;
    try {
      replacement = validateTokenPair(
        await runTwitchOperation(
          (signal) => provider.refresh(pair.refreshToken, signal),
          providerDeadline,
          cancel,
        ),
      );
    } catch (error) {
      if (error instanceof RefreshNotConsumed) {
        guard.finishRefresh(generation);
        return this.defer();
      }
      guard.requireReauthorization(generation, 'refreshing');
      this.phase = 'reauthorize';
      return undefined;
    }
    const record = guard.inspect();
    if (!this.commitAllowed() || record.state !== 'refreshing' || record.generation !== generation)
      return undefined;
    // Persist the rotated pair before any further provider call. A crash while
    // the guard says refreshing cannot silently retry the old refresh token.
    store.save(replacement, generation, clock.now());
    if (this.revoking) {
      // The pending durable revoke acquires the same exclusion and loads this
      // replacement for cleanup. No caller receives it.
      guard.finishRefresh(generation);
      return undefined;
    }
    try {
      if (
        !this.commitAllowed(cancel) ||
        !(await this.matches(replacement, cancel)) ||
        !this.commitAllowed(cancel)
      )
        throw new Error();
    } catch {
      guard.requireReauthorization(generation, 'refreshing');
      this.phase = 'reauthorize';
      return undefined;
    }
    guard.finishRefresh(generation);
    this.validUntil = clock.now() + hour;
    return this.readyCandidate(replacement, generation);
  }

  private readyCandidate(pair: TokenPair, generation: string): AccessCandidate | undefined {
    if (pair.expiresAt <= this.options.clock.now()) {
      this.validUntil = 0;
      this.phase = 'expired';
      return undefined;
    }
    this.generation = generation;
    this.phase = 'ready';
    return { accessToken: pair.accessToken, expiresAt: pair.expiresAt, generation };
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
        if (store.load(grant.generation) === undefined) throw new Error();
        this.options.guard = nextGuard;
      } catch {
        this.phase = 'guard-blocked';
        throw new Error('Twitch key rotation requires owner recovery');
      }
    });
  }

  /** Commit a durable block before quiescing transport or making any provider revoke call. */
  async revoke(quiesce: () => Promise<void>): Promise<boolean> {
    if (this.revoking) return false;
    this.revoking = true;
    this.revokeRequiresOwner = true;
    this.validUntil = 0;
    this.phase = 'revocation-pending';
    try {
      const { pair, generation } = await this.options.exclusive(async () => {
        const { guard, store } = this.options;
        const grant = guard.inspect();
        let pair: TokenPair | undefined;
        if (grant.state === 'active' || grant.state === 'reauthorize') {
          try {
            pair = store.load(grant.generation);
          } catch {
            /* Block and clear even if unreadable. */
          }
        }
        const generation = grant.state === 'blocked' ? grant.generation : guard.block();
        store.clear();
        return { pair, generation };
      });
      await runTwitchOperation(() => quiesce(), providerDeadline);
      const cleared = await this.options.exclusive(async () => {
        const { guard, provider } = this.options;
        const canRevoke = () => {
          const state = guard.inspect();
          return (
            state.state === 'blocked' &&
            state.generation === generation &&
            this.options.permitsTwitch() === true
          );
        };
        if (pair === undefined || !canRevoke()) return false;
        const accessToken = pair.accessToken;
        return (
          (await runTwitchOperation(
            (signal) => provider.revoke(accessToken, signal),
            providerDeadline,
          )) &&
          canRevoke() &&
          (await runTwitchOperation(
            (signal) => provider.subscriptionsCleared(signal),
            providerDeadline,
          ))
        );
      });
      this.revokeRequiresOwner = !cleared;
      this.phase = cleared ? 'reauthorize' : 'revocation-pending';
      return cleared;
    } catch {
      // If no write reached disk, a new process has no evidence of this intent.
      // This process stays latched, and no provider revoke has run on that path.
      return false;
    } finally {
      this.revoking = false;
    }
  }
}
