import { createHash, hkdfSync } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { SettingsService } from '../config/settings-service.js';
import type { Env } from '../config/env.js';
import type { Clock } from '../core/clock.js';
import type { TombstoneStore } from '../core/tombstones.js';
import type { OutboxRepository } from '../db/repositories/outbox-repository.js';
import type { DashboardLiveState } from '../modules/dashboard/payload.js';
import { TwitchAuth, type AuthStatus, type OAuthProvider } from './auth.js';
import { CredentialGuard } from './credential-guard.js';
import { TwitchEventSubAdapter, type SocketFactory } from './eventsub-adapter.js';
import type { EventSubProvider, EventSubStatus } from './eventsub.js';
import { TwitchHelixAdapter } from './helix-adapter.js';
import type { HelixProvider } from './helix.js';
import type { HttpTransport } from './http-transport.js';
import { TwitchOAuthAdapter } from './oauth-adapter.js';
import { createStreamSession } from './stream-session.js';
import { TokenCipher, TwitchTokenStore } from './token-store.js';

/**
 * Step 3 runtime composition (Issue #41).
 *
 * Two independent, strict default-false environment gates:
 * - TWITCH_RUNTIME_ENABLED composes the runtime (auth + session objects,
 *   honest /status). With it off, complete configuration still constructs
 *   nothing and makes no provider-shaped calls.
 * - TWITCH_COLLECTION_ENABLED separately permits EventSub subscription,
 *   socket and reconciliation work. Runtime-on/collection-off is inert:
 *   no socket, no subscription, no reconciliation, no token use.
 * Neither gate is opened by announcement_collection_enabled, and a
 * malformed flag value is disabled, never guessed and never fatal to
 * Discord-only operation.
 *
 * Concurrency: credential operations serialize through the shared
 * executor exactly once (auth's `exclusive`). The 2-second tick calls
 * EventSubClient.poll() outside the executor: poll evaluates welcome,
 * keepalive and backoff deadlines synchronously on every tick, while
 * background work coalesces inside the client. Holding the executor
 * across poll would deadlock against auth access work queued behind it.
 */

export type GateState = 'enabled' | 'disabled' | 'malformed';

/** Strict flag parsing: only the exact string 'true' enables. */
export function parseGate(value: string | undefined): GateState {
  if (value === 'true') return 'enabled';
  if (value === undefined || value === '' || value === 'false') return 'disabled';
  return 'malformed';
}

export interface TwitchRuntimeStatus {
  auth: AuthStatus;
  eventSub: EventSubStatus;
  collection: GateState;
}

export interface TwitchRuntime {
  status(): TwitchRuntimeStatus;
  readLive(): DashboardLiveState | null;
  /** Begin collection work if the collection gate is open; otherwise inert. */
  start(): void;
  /** One scheduler tick: deadline evaluation plus coalesced background work. */
  tick(): void;
  /** Close the socket and drain transport work. Safe to call repeatedly. */
  stop(): Promise<void>;
}

export interface TwitchRuntimeOptions {
  env: Env;
  db: Database.Database;
  settings: SettingsService;
  outbox: OutboxRepository;
  tombstones: TombstoneStore;
  clock: Clock;
  guildId: string;
  /** Directory for guard/sentinel files when TWITCH_GUARD_DIR is unset. */
  guardDir: string;
  /** Shared serialized executor (purge exclusion); acquired once per unit. */
  runExclusive<T>(work: () => Promise<T>): Promise<T>;
  /** Ownership/restore base gate; tombstone publish gate is added inside. */
  permitted(): boolean;
  /**
   * Base gate for committing an already-started rotation during
   * shutdown drain (ownership held; shutdown itself does not block).
   * Defaults to permitted.
   */
  commitPermitted?(): boolean;
  /** Injectable transports for tests; production defaults otherwise. */
  transport?: HttpTransport;
  socketFactory?: SocketFactory;
  providers?: {
    oauth?: OAuthProvider;
    helix?: HelixProvider;
    eventSub?: EventSubProvider;
  };
  log?(message: string): void;
}

/**
 * Derive the 32-byte credential key from TOKEN_ENCRYPTION_KEY material.
 * HKDF with a fixed info string domain-separates this use; the key ID is
 * a short digest so rotation is detectable in stored envelopes without
 * revealing key material.
 */
export function deriveTwitchKey(material: string): { key: Buffer; keyId: string } {
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(material, 'utf8'),
      Buffer.alloc(0),
      'gremlinbot:twitch:token-key:v1',
      32,
    ),
  );
  const keyId = createHash('sha256').update(key).digest('hex').slice(0, 8);
  return { key, keyId };
}

interface TwitchConfig {
  clientId: string;
  clientSecret: string;
  broadcasterId: string;
  encryptionKey: string;
}

function completeConfig(env: Env): TwitchConfig | undefined {
  const { TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, TWITCH_BROADCASTER_ID, TOKEN_ENCRYPTION_KEY } =
    env;
  if (
    TWITCH_CLIENT_ID === undefined ||
    TWITCH_CLIENT_SECRET === undefined ||
    TWITCH_BROADCASTER_ID === undefined ||
    TOKEN_ENCRYPTION_KEY === undefined
  )
    return undefined;
  return {
    clientId: TWITCH_CLIENT_ID,
    clientSecret: TWITCH_CLIENT_SECRET,
    broadcasterId: TWITCH_BROADCASTER_ID,
    encryptionKey: TOKEN_ENCRYPTION_KEY,
  };
}

/**
 * Compose the Twitch runtime, or return undefined when the runtime gate
 * is closed/malformed or configuration is incomplete. Returning
 * undefined is the safe disabled startup: Discord and dashboard run
 * exactly as before Step 3.
 */
export function createTwitchRuntime(options: TwitchRuntimeOptions): TwitchRuntime | undefined {
  const runtimeGate = parseGate(options.env.TWITCH_RUNTIME_ENABLED);
  if (runtimeGate !== 'enabled') {
    if (runtimeGate === 'malformed')
      options.log?.('TWITCH_RUNTIME_ENABLED is malformed; Twitch runtime stays disabled');
    return undefined;
  }
  const config = completeConfig(options.env);
  if (config === undefined) {
    options.log?.(
      'TWITCH_RUNTIME_ENABLED is on but Twitch configuration is incomplete; Twitch runtime stays disabled',
    );
    return undefined;
  }
  const collectionGate = parseGate(options.env.TWITCH_COLLECTION_ENABLED);
  if (collectionGate === 'malformed')
    options.log?.('TWITCH_COLLECTION_ENABLED is malformed; Twitch collection stays disabled');

  const identity = { clientId: config.clientId, broadcasterId: config.broadcasterId };
  const { key, keyId } = deriveTwitchKey(config.encryptionKey);
  const guard = new CredentialGuard(
    options.env.TWITCH_GUARD_DIR ?? options.guardDir,
    key,
    identity,
  );
  const store = new TwitchTokenStore(options.db, new TokenCipher(keyId, key, identity));
  const permitted = () =>
    options.permitted() &&
    !options.tombstones.restoreMarkerPresent() &&
    options.tombstones.canPublish();
  const commitPermitted = () =>
    (options.commitPermitted ?? options.permitted)() &&
    !options.tombstones.restoreMarkerPresent() &&
    options.tombstones.canPublish();

  const oauth =
    options.providers?.oauth ??
    new TwitchOAuthAdapter({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      broadcasterId: config.broadcasterId,
      clock: options.clock,
      ...(options.transport === undefined ? {} : { transport: options.transport }),
    });
  const auth = new TwitchAuth({
    clock: options.clock,
    identity,
    guard,
    store,
    provider: oauth,
    exclusive: options.runExclusive,
    permitsTwitch: permitted,
    permitsRotationCommit: commitPermitted,
  });
  const session = createStreamSession({
    db: options.db,
    clock: options.clock,
    settings: options.settings,
    outbox: options.outbox,
    guildId: options.guildId,
    permitted,
    tombstones: options.tombstones,
    broadcasterId: config.broadcasterId,
    eventSubProvider:
      options.providers?.eventSub ??
      new TwitchEventSubAdapter({
        clientId: config.clientId,
        clock: options.clock,
        ...(options.transport === undefined ? {} : { transport: options.transport }),
        ...(options.socketFactory === undefined ? {} : { socketFactory: options.socketFactory }),
      }),
    helixProvider:
      options.providers?.helix ??
      new TwitchHelixAdapter({
        clientId: config.clientId,
        clock: options.clock,
        ...(options.transport === undefined ? {} : { transport: options.transport }),
      }),
    access: (reason, signal, rejectedToken) => auth.access(reason, signal, rejectedToken),
  });

  let started = false;
  return {
    status: () => ({
      auth: auth.status,
      eventSub: session.eventSub.state,
      collection: collectionGate,
    }),
    readLive: () => (collectionGate === 'enabled' ? session.readLive() : null),
    start() {
      if (started) return;
      started = true;
      if (collectionGate !== 'enabled') return;
      void session.eventSub.start().catch(() => undefined);
    },
    tick() {
      if (!started || collectionGate !== 'enabled') return;
      // Deadline evaluation happens synchronously inside poll() on every
      // tick, even while prior background work is pending; the returned
      // promise is background work and is never awaited by the scheduler.
      void session.eventSub.poll().catch(() => undefined);
    },
    async stop() {
      started = false;
      await session.eventSub.stop();
      // Drain an owned credential rotation before the caller releases
      // locks or closes the database (bounded by provider deadlines).
      await auth.drain();
    },
  };
}
