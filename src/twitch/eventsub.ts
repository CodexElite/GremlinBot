import { z } from 'zod';
import type { Clock } from '../core/clock.js';
import { runTwitchOperation } from './operation.js';

/** Normal bot startup has no Twitch adapter installed under the dummy-only gate. */
export const EVENTSUB_STATE = 'not_implemented' as const;
const initialEndpoint = 'wss://eventsub.wss.twitch.tv/ws';
const welcomeTimeout = 10_000;
const subscriptionTypes = ['stream.online', 'stream.offline', 'channel.update'] as const;
type SubscriptionType = (typeof subscriptionTypes)[number];

export type EventSubStatus =
  | 'disconnected'
  | 'awaiting-welcome'
  | 'active'
  | 'handing-off'
  | 'backoff'
  | 'credential-blocked';

interface SocketHandlers {
  message(message: unknown): Promise<void>;
  close(): Promise<void>;
}

/** Simulated socket and subscription operations. No live adapter is installed by Slice 1. */
export interface SimulatedEventSubProvider {
  readonly simulated: true;
  open(url: string, handlers: SocketHandlers): { close(): void };
  subscribe(
    request: {
      type: SubscriptionType;
      version: '1' | '2';
      sessionId: string;
      userToken: string;
      broadcasterId: string;
    },
    signal: AbortSignal,
  ): Promise<void>;
}

const sessionMessage = z.object({
  payload: z.object({
    session: z.object({
      id: z.string().min(1),
      keepalive_timeout_seconds: z.number().finite().positive().max(600).nullish(),
      reconnect_url: z.string().nullish(),
    }),
  }),
});
const messageEnvelope = z.object({
  metadata: z.object({ message_type: z.string(), message_id: z.string().min(1) }),
});

/** Simulated provider rate-limit boundary, expressed in the injected clock's epoch. */
export class EventSubRateLimited extends Error {
  constructor(readonly retryAt: number) {
    super('Twitch EventSub rate-limited');
  }
}

interface Session {
  socket?: { close(): void };
  deadline: number;
  keepaliveMs?: number;
  source: 'fresh' | 'directed';
}

interface EventSubOptions {
  clock: Clock;
  provider: SimulatedEventSubProvider;
  broadcasterId: string;
  access(reason: 'reconnect' | 'periodic', signal: AbortSignal): Promise<string | undefined>;
  /** Use the same restore/purge exclusion as TwitchAuth and recheck after each await. */
  permitted(): boolean;
  /** Slice 2 supplies Helix reconciliation. No notification passes a failed barrier. */
  reconcile(signal: AbortSignal): Promise<void>;
  notification(message: unknown, signal: AbortSignal): void | Promise<void>;
  onReadyChange?(): void;
  onPoll?(): void;
  onActivePoll?(signal: AbortSignal): Promise<void>;
}

function reconnectEndpoint(value: string | null | undefined): string {
  const url = new URL(value ?? '');
  if (
    url.protocol !== 'wss:' ||
    url.hostname !== 'eventsub.wss.twitch.tv' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    url.pathname !== '/ws'
  ) {
    throw new Error('Invalid Twitch reconnect endpoint');
  }
  return value as string;
}

/** Serialized EventSub transport state machine driven by an injected clock and poll cycle. */
export class EventSubClient {
  private stateValue: EventSubStatus = 'disconnected';
  private current: Session | undefined;
  private replacement: Session | undefined;
  private enabled = false;
  private ready = false;
  private backoffUntil = 0;
  private failures = 0;
  private lastReconnect: string | undefined;
  private queue = Promise.resolve();
  private transition = 0;
  private run = 0;
  private operation: { controller: AbortController; deadline: number } | undefined;

  constructor(private readonly options: EventSubOptions) {
    if (options.provider.simulated !== true)
      throw new Error('Only simulated Twitch EventSub is enabled');
  }

  /** Secret-free transport status. */
  get state(): EventSubStatus {
    return this.stateValue;
  }

  /** A subscribed, reconciled session is ready to forward events. */
  get connected(): boolean {
    return this.ready && this.current !== undefined;
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.run;
    this.queue = this.queue.then(async () => {
      if (this.run !== run) return;
      const transition = this.transition;
      try {
        await work();
      } catch (error) {
        if (this.enabled && this.transition === transition) {
          this.backoff(error instanceof EventSubRateLimited ? error.retryAt : undefined);
        }
      }
    });
    return this.queue;
  }

  private async wait<T>(work: (signal: AbortSignal) => Promise<T>, until = Infinity): Promise<T> {
    const now = this.options.clock.now();
    const deadline = Math.min(until, now + welcomeTimeout);
    const controller = new AbortController();
    const operation = { controller, deadline };
    this.operation = operation;
    try {
      return await runTwitchOperation(work, deadline - now, controller.signal);
    } finally {
      if (this.operation === operation) this.operation = undefined;
    }
  }

  /** Start a fresh session, with credential validation before opening the socket. */
  start(): Promise<void> {
    if (this.enabled) return this.queue;
    this.enabled = true;
    this.stateValue = 'disconnected';
    this.backoffUntil = 0;
    return this.enqueue(() => this.begin());
  }

  /** Stop delivery immediately and wait until the current callback exits. */
  stop(): Promise<void> {
    this.enabled = false;
    this.run += 1;
    this.closeSessions();
    this.stateValue = 'disconnected';
    return this.queue;
  }

  /** Check welcome, keepalive and backoff deadlines and validate persistent credentials. */
  poll(): Promise<void> {
    this.options.onPoll?.();
    // The watchdog never waits behind the work it must terminate.
    if (this.enabled) {
      if (!this.options.permitted()) {
        this.block();
        return this.queue;
      }
      const now = this.options.clock.now();
      if (
        now >= (this.operation?.deadline ?? Infinity) ||
        now >= (this.current?.deadline ?? Infinity) ||
        now >= (this.replacement?.deadline ?? Infinity)
      ) {
        this.backoff();
        return this.queue;
      }
    }
    if (this.operation !== undefined) return this.queue;
    return this.enqueue(async () => {
      if (!this.enabled) return;
      const now = this.options.clock.now();
      if (!this.options.permitted()) {
        this.block();
        return;
      }
      if (this.current === undefined) {
        if (now >= this.backoffUntil) await this.begin();
      } else if (
        now >= this.current.deadline ||
        (this.replacement !== undefined && now >= this.replacement.deadline)
      ) {
        this.backoff();
      } else if (
        (await this.wait(
          (signal) => this.options.access('periodic', signal),
          this.current?.deadline,
        )) === undefined ||
        !this.options.permitted()
      ) {
        if (this.enabled) this.block();
      } else if (this.connected && this.options.onActivePoll !== undefined) {
        await this.wait(this.options.onActivePoll, this.current.deadline);
      }
    });
  }

  private async begin(): Promise<void> {
    if (!this.enabled) return;
    if (
      !this.options.permitted() ||
      (await this.wait(
        (signal) => this.options.access('reconnect', signal),
        this.current?.deadline,
      )) === undefined
    ) {
      if (this.enabled) this.block();
      return;
    }
    if (!this.enabled) return;
    if (!this.options.permitted()) {
      this.block();
      return;
    }
    this.stateValue = 'awaiting-welcome';
    this.open(initialEndpoint, 'fresh');
  }

  private open(url: string, source: Session['source']): void {
    const session: Session = { source, deadline: this.options.clock.now() + welcomeTimeout };
    if (source === 'fresh') this.current = session;
    else this.replacement = session;
    session.socket = this.options.provider.open(url, {
      message: (data) => this.enqueue(() => this.message(session, data)),
      close: () => {
        if (session === this.current || session === this.replacement) this.backoff();
        return this.queue;
      },
    });
  }

  private async message(session: Session, raw: unknown): Promise<void> {
    if (!this.enabled || (session !== this.current && session !== this.replacement)) return;
    if (!this.options.permitted()) {
      this.block();
      return;
    }
    const now = this.options.clock.now();
    if (now >= session.deadline) {
      this.backoff();
      return;
    }
    const envelope = messageEnvelope.safeParse(raw);
    if (!envelope.success) return;
    const { message_type: type, message_id: messageId } = envelope.data.metadata;
    if (type === 'session_welcome') {
      if (session.keepaliveMs !== undefined) return;
      const {
        payload: { session: data },
      } = sessionMessage.parse(raw);
      const keepalive =
        data.keepalive_timeout_seconds ??
        (session.source === 'directed' ? (this.current?.keepaliveMs ?? 0) / 1000 : 0);
      if (keepalive <= 0) {
        this.backoff();
        return;
      }
      session.keepaliveMs = keepalive * 1000;
      if (session.source === 'fresh')
        await this.subscribe(session, data.id, now + session.keepaliveMs);
      else await this.handoff(session);
      return;
    }
    if (session !== this.current || session.keepaliveMs === undefined || !this.ready) return;
    if (type === 'session_keepalive' || type === 'notification' || type === 'session_reconnect') {
      session.deadline = now + session.keepaliveMs;
    }
    if (type === 'notification') {
      await this.wait(async (signal) => this.options.notification(raw, signal), session.deadline);
    }
    if (
      type === 'session_reconnect' &&
      this.replacement === undefined &&
      this.lastReconnect !== messageId
    ) {
      const {
        payload: { session: data },
      } = sessionMessage.parse(raw);
      const token = await this.wait(
        (signal) => this.options.access('reconnect', signal),
        this.current?.deadline,
      );
      if (!this.enabled || session !== this.current) return;
      if (token === undefined || !this.options.permitted()) {
        this.block();
        return;
      }
      this.lastReconnect = messageId;
      this.stateValue = 'handing-off';
      this.open(reconnectEndpoint(data.reconnect_url), 'directed');
    }
    if (type === 'revocation') this.block();
  }

  private async subscribe(
    session: Session,
    sessionId: string,
    keepaliveDeadline: number,
  ): Promise<void> {
    for (const type of subscriptionTypes) {
      const userToken = await this.wait(
        (signal) => this.options.access('periodic', signal),
        this.current?.deadline,
      );
      if (!this.enabled || this.current !== session) return;
      if (!this.options.permitted() || userToken === undefined) {
        this.block();
        return;
      }
      if (this.options.clock.now() >= session.deadline) {
        this.backoff();
        return;
      }
      await this.wait(
        (signal) =>
          this.options.provider.subscribe(
            {
              type,
              version: type === 'channel.update' ? '2' : '1',
              sessionId,
              userToken,
              broadcasterId: this.options.broadcasterId,
            },
            signal,
          ),
        session.deadline,
      );
    }
    if (!this.enabled || this.current !== session) return;
    if (!this.options.permitted()) {
      this.block();
      return;
    }
    session.deadline = keepaliveDeadline;
    await this.wait((signal) => this.options.reconcile(signal), keepaliveDeadline);
    if (!this.enabled || this.current !== session) return;
    if (!this.options.permitted()) {
      this.block();
      return;
    }
    // Preserve the welcome-based keepalive deadline. Reconciliation itself
    // cannot prove the socket remained healthy during the wait.
    session.deadline = keepaliveDeadline;
    if (this.options.clock.now() >= session.deadline) {
      this.backoff();
      return;
    }
    this.failures = 0;
    this.ready = true;
    this.stateValue = 'active';
    this.options.onReadyChange?.();
  }

  private async handoff(session: Session): Promise<void> {
    const userToken = await this.wait(
      (signal) => this.options.access('periodic', signal),
      this.current?.deadline,
    );
    if (!this.enabled || this.replacement !== session) return;
    if (!this.options.permitted() || userToken === undefined) {
      this.block();
      return;
    }
    if (this.options.clock.now() >= session.deadline) {
      this.backoff();
      return;
    }
    const previous = this.current;
    this.current = session;
    this.replacement = undefined;
    session.deadline = this.options.clock.now() + (session.keepaliveMs ?? 0);
    this.stateValue = 'active';
    previous?.socket?.close();
  }

  private closeSessions(): void {
    this.transition += 1;
    this.operation?.controller.abort();
    const current = this.current;
    const replacement = this.replacement;
    this.current = undefined;
    this.replacement = undefined;
    const wasReady = this.ready;
    this.ready = false;
    current?.socket?.close();
    replacement?.socket?.close();
    if (wasReady) this.options.onReadyChange?.();
  }

  private block(): void {
    this.closeSessions();
    this.stateValue = 'credential-blocked';
    this.backoffUntil = this.options.clock.now() + 30_000;
  }

  private backoff(retryAt?: number): void {
    this.closeSessions();
    this.stateValue = 'backoff';
    this.failures += 1;
    this.lastReconnect = undefined;
    this.backoffUntil = Math.max(
      this.options.clock.now() + Math.min(30_000, 1000 * 2 ** Math.min(this.failures - 1, 5)),
      retryAt !== undefined && Number.isFinite(retryAt) ? retryAt : 0,
    );
  }
}
