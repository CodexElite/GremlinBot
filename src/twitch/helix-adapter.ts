import { HelixUnauthorizedError, type HelixProvider } from './helix.js';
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
  transport?: HttpTransport;
}

export class TwitchHelixAdapter implements HelixProvider {
  private readonly transport: HttpTransport;

  constructor(private readonly options: HelixAdapterOptions) {
    this.transport = options.transport ?? fetchTransport;
  }

  private async read(url: URL, token: string, signal: AbortSignal): Promise<unknown> {
    const response = await this.transport(url.href, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Client-Id': this.options.clientId,
      },
      signal,
    });
    if (response.status === 401) throw new HelixUnauthorizedError();
    if (response.status !== 200) throw new Error('Helix request failed');
    return parseJsonBody(response.text);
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
    return this.read(url, token, signal);
  }
}
