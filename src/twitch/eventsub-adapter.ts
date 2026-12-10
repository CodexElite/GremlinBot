import type { Clock } from '../core/clock.js';
import { EventSubRateLimited, type EventSubProvider } from './eventsub.js';
import { fetchTransport, type HttpTransport } from './http-transport.js';

/**
 * Production EventSub adapter
 * (https://dev.twitch.tv/docs/eventsub/handling-websocket-events).
 *
 * The socket factory is injectable so tests drive dummy sockets; the
 * default is Node 24's global WebSocket. Endpoint validation (initial
 * and directed reconnect) already happened in EventSubClient before
 * `open` is called — this adapter never invents a URL.
 *
 * Frame hygiene: only bounded text frames that parse as JSON objects are
 * forwarded. Malformed or oversized frames are dropped, which lets the
 * keepalive deadline fail the session closed into backoff instead of
 * acting on partial evidence.
 */

const SUBSCRIPTIONS_URL = 'https://api.twitch.tv/helix/eventsub/subscriptions';
const MAX_FRAME_BYTES = 64 * 1024;

export interface EventSubSocket {
  close(): void;
  addEventListener(
    type: 'message' | 'close' | 'error',
    listener: (event: { data?: unknown }) => void,
  ): void;
}

export type SocketFactory = (url: string) => EventSubSocket;

interface EventSubAdapterOptions {
  clientId: string;
  clock: Clock;
  transport?: HttpTransport;
  socketFactory?: SocketFactory;
}

export class TwitchEventSubAdapter implements EventSubProvider {
  private readonly transport: HttpTransport;
  private readonly socketFactory: SocketFactory;

  constructor(private readonly options: EventSubAdapterOptions) {
    this.transport = options.transport ?? fetchTransport;
    this.socketFactory =
      options.socketFactory ?? ((url) => new WebSocket(url) as unknown as EventSubSocket);
  }

  open(
    url: string,
    handlers: { message(message: unknown): Promise<void>; close(): Promise<void> },
  ): { close(): void } {
    const socket = this.socketFactory(url);
    let closed = false;
    const notifyClose = () => {
      if (closed) return;
      closed = true;
      void handlers.close().catch(() => undefined);
    };
    socket.addEventListener('message', (event) => {
      if (closed || typeof event.data !== 'string') return;
      if (Buffer.byteLength(event.data, 'utf8') > MAX_FRAME_BYTES) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data) as unknown;
      } catch {
        return;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
      void handlers.message(parsed).catch(() => undefined);
    });
    socket.addEventListener('close', notifyClose);
    socket.addEventListener('error', () => {
      try {
        socket.close();
      } catch {
        // The close notification below is the state transition that matters.
      }
      notifyClose();
    });
    return {
      close() {
        if (closed) return;
        closed = true;
        try {
          socket.close();
        } catch {
          // Already gone; EventSubClient owns the resulting state.
        }
      },
    };
  }

  async subscribe(
    request: {
      type: 'stream.online' | 'stream.offline' | 'channel.update';
      version: '1' | '2';
      sessionId: string;
      userToken: string;
      broadcasterId: string;
    },
    signal: AbortSignal,
  ): Promise<void> {
    const response = await this.transport(SUBSCRIPTIONS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${request.userToken}`,
        'Client-Id': this.options.clientId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: request.type,
        version: request.version,
        condition: { broadcaster_user_id: request.broadcasterId },
        transport: { method: 'websocket', session_id: request.sessionId },
      }),
      signal,
    });
    if (response.status === 429) {
      // Ratelimit-Reset is epoch seconds. A missing or past value falls
      // back to a conservative one-minute retry horizon.
      const reset = Number(response.header('ratelimit-reset'));
      const retryAt =
        Number.isFinite(reset) && reset > 0
          ? Math.max(reset * 1000, this.options.clock.now() + 1000)
          : this.options.clock.now() + 60_000;
      throw new EventSubRateLimited(retryAt);
    }
    // Twitch returns 202 Accepted for a created subscription. Anything
    // else (including 409 for an existing subscription) fails the
    // session into backoff rather than assuming coverage.
    if (response.status !== 202) throw new Error('EventSub subscription was rejected');
  }
}
