import { DiscordAPIError, RateLimitError, REST, Routes } from 'discord.js';
import type {
  AnnouncementBody,
  AnnouncementGateway,
  SendResult,
} from '../modules/publications/announcement-dispatcher.js';
import type { HistoryPage } from '../modules/publications/announcement-history.js';

/**
 * Production Discord transport for announcements (Issue #40).
 *
 * This adapter owns a dedicated REST instance with retries disabled
 * and rate limits rejected, separate from the dashboard client's REST:
 * the dashboard deliberately queues through rate limits (accepted
 * Phase 1 behaviour, P2-D04), while an announcement send must make
 * exactly one POST attempt per dispatch so the P2-D06 schedule and
 * the fence rechecks around each external call stay authoritative.
 * A transport-level retry here would bypass both.
 *
 * Outcome classification is conservative. Only a Discord response
 * that proves the request was processed and rejected counts as
 * proven non-delivery; a rate limit is proven non-delivery with its
 * Retry-After. Server errors, network failures and aborts are
 * ambiguous (`unknown`) and reconcile through history — never a
 * blind retry. History reads throw on any failure; the dispatcher
 * parks the job `needs_review` rather than treating an incomplete
 * read as absence.
 *
 * Nothing here logs request bodies or credentials.
 */

/** The slice of the REST client this adapter uses; injectable for tests. */
export interface AnnouncementRest {
  post(route: string, options: { body: unknown; signal: AbortSignal }): Promise<unknown>;
  get(route: string, options: { query: URLSearchParams; signal: AbortSignal }): Promise<unknown>;
}

const HISTORY_PAGE_SIZE = 100;

export class DiscordAnnouncementGateway implements AnnouncementGateway {
  private readonly rest: AnnouncementRest;
  private readonly readBotUserId: () => string;

  constructor(options: { token: string; botUserId: () => string; rest?: AnnouncementRest }) {
    this.readBotUserId = options.botUserId;
    this.rest =
      options.rest ??
      new REST({ retries: 0, rejectOnRateLimit: () => true }).setToken(options.token);
  }

  get botUserId(): string {
    return this.readBotUserId();
  }

  async send(channel: string, body: AnnouncementBody, signal: AbortSignal): Promise<SendResult> {
    try {
      const message = await this.rest.post(Routes.channelMessages(channel), { body, signal });
      return { kind: 'accepted', message };
    } catch (error) {
      return classifySendError(error);
    }
  }

  async history(
    channel: string,
    before: string | undefined,
    signal: AbortSignal,
  ): Promise<HistoryPage> {
    const query = new URLSearchParams({ limit: String(HISTORY_PAGE_SIZE) });
    if (before !== undefined) query.set('before', before);
    const page = await this.rest.get(Routes.channelMessages(channel), { query, signal });
    if (!Array.isArray(page)) throw new Error('Discord history response was not a page');
    // A short page is authoritative exhaustion: Discord returns fewer
    // than the requested limit only when no older messages remain.
    return { messages: page, exhausted: page.length < HISTORY_PAGE_SIZE };
  }
}

function classifySendError(error: unknown): SendResult {
  if (error instanceof RateLimitError) {
    return { kind: 'not-delivered', retryAfterMs: error.retryAfter };
  }
  if (error instanceof DiscordAPIError) {
    // 408/409 leave delivery ambiguous; 5xx may or may not have
    // processed the POST. Both reconcile through history.
    if (error.status === 408 || error.status === 409 || error.status >= 500)
      return { kind: 'unknown' };
    // Remaining 4xx responses prove the request was rejected without
    // delivery. Validation, auth, permission and unknown-channel
    // rejections cannot succeed on retry; anything else gets the
    // ordinary P2-D06 backoff.
    const permanent = [400, 401, 403, 404].includes(error.status);
    return { kind: 'not-delivered', ...(permanent ? { permanent: true } : {}) };
  }
  // Network failure, abort, or anything unrecognised: the POST may
  // have landed. Ambiguous by definition.
  return { kind: 'unknown' };
}
