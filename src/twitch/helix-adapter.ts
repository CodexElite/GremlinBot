import type { Clock } from '../core/clock.js';
import {
  HelixRateLimitedError,
  HelixUnauthorizedError,
  MAX_HELIX_RATE_LIMIT_MS,
  type HelixProvider,
} from './helix.js';
import { fetchTransport, parseJsonBody, type HttpTransport } from './http-transport.js';

/**
 * Production Helix adapter (https://dev.twitch.tv/docs/api/reference).
 * Returns Twitch's raw snake_case payloads: HelixClient already validates
 * that exact shape, so normalization here would only duplicate it. Any
 * non-200 is a thrown failure — a failed read must never look like an
 * authoritative "offline" snapshot.
 */

const STREAMS_URL = 'https://api.twitch.tv/helix/streams';
const VIDEOS_URL = 'https://api.twitch.tv/helix/videos';

interface HelixAdapterOptions {
  clientId: string;
  clock: Clock;
  transport?: HttpTransport;
}

export class TwitchHelixAdapter implements HelixProvider {
  private readonly transport: HttpTransport;

  constructor(private readonly options: HelixAdapterOptions) {
    this.transport = options.transport ?? fetchTransport;
  }

  private async read(
    url: URL,
    token: string,
    signal: AbortSignal,
    maxResponseBytes: number = 65_536,
  ): Promise<unknown> {
    const response = await this.transport(url.href, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Client-Id': this.options.clientId,
      },
      signal,
      maxResponseBytes,
    });
    if (response.status === 401) throw new HelixUnauthorizedError();
    if (response.status === 429) {
      // Ratelimit-Reset is epoch seconds. Missing/past values get a
      // conservative one-minute horizon; far-future values are capped
      // so a broken header cannot suppress reads indefinitely.
      const now = this.options.clock.now();
      const reset = Number(response.header('ratelimit-reset'));
      const retryAt =
        Number.isFinite(reset) && reset * 1000 > now
          ? Math.min(reset * 1000, now + MAX_HELIX_RATE_LIMIT_MS)
          : now + 60_000;
      throw new HelixRateLimitedError(retryAt);
    }
    if (response.status !== 200) throw new Error('Helix request failed');
    return parseJsonBody(response.text, maxResponseBytes);
  }

  getStreams(broadcasterId: string, token: string, signal: AbortSignal): Promise<unknown> {
    const url = new URL(STREAMS_URL);
    url.searchParams.set('user_id', broadcasterId);
    return this.read(url, token, signal);
  }

  getVideos(broadcasterId: string, token: string, signal: AbortSignal): Promise<unknown> {
    const url = new URL(VIDEOS_URL);
    url.searchParams.set('user_id', broadcasterId);
    url.searchParams.set('type', 'archive');
    url.searchParams.set('first', '100');
    return this.read(url, token, signal, 512 * 1024);;
  }
}
