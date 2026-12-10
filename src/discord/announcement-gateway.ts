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
 * Destination authentication: before any send or history read, the
 * pinned channel is verified to belong to the configured guild. The
 * reservation's guild field and the command router's guild check do
 * not authenticate the destination itself; without this check a
 * misconfigured channel ID could disclose announcement text in
 * another guild the bot can post to. Verification fails closed:
 * a foreign channel is proven non-delivery (permanent — the pinned
 * destination cannot become correct), an unverifiable channel is
 * proven non-delivery under P2-D06 backoff, and history reads throw
 * so the dispatcher parks incomplete evidence. A channel cannot move
 * between guilds, so verified channels are cached for the process
 * lifetime; a configuration change pins a different channel ID and
 * is verified separately.
 *
 * History evidence: without Read Message History, Discord can return
 * a permission-filtered empty page that looks like exhaustion. The
 * adapter therefore checks history access immediately before and
 * after every page read and throws when either check fails, so a
 * filtered page never establishes absence or uniqueness on its own
 * and a short page only proves exhaustion with fresh access evidence
 * on both sides of the read. (Access revoked and restored within a
 * single read remains undetectable; search bounds and exact-match
 * rules still apply.) The access check itself is bounded by the
 * caller's abort signal, including an uncached channel fetch behind
 * it.
 *
 * Outcome classification is conservative. Only a Discord response
 * that proves the request was processed and rejected counts as
 * proven non-delivery; a rate limit is proven non-delivery with its
 * Retry-After. Server errors, network failures and aborts are
 * ambiguous (`unknown`) and reconcile through history — never a
 * blind retry. One documented limitation: if a 4xx response body
 * cannot be read or parsed, `@discordjs/rest` loses the HTTP status
 * before this adapter sees the error, so that proven rejection is
 * conservatively reported `unknown` and reconciles or parks instead
 * of dead-lettering. No status is ever inferred from a generic
 * exception.
 *
 * Nothing here logs request bodies or credentials.
 */

/** The slice of the REST client this adapter uses; injectable for tests. */
export interface AnnouncementRest {
  post(route: string, options: { body: unknown; signal: AbortSignal }): Promise<unknown>;
  get(route: string, options: { query?: URLSearchParams; signal: AbortSignal }): Promise<unknown>;
}

const HISTORY_PAGE_SIZE = 100;

class DestinationError extends Error {
  constructor(readonly kind: 'foreign' | 'unverifiable') {
    super(`Announcement destination ${kind}`);
  }
}

export class DiscordAnnouncementGateway implements AnnouncementGateway {
  private readonly rest: AnnouncementRest;
  private readonly readBotUserId: () => string;
  private readonly guildId: string;
  private readonly canReadHistory: (channelId: string, signal: AbortSignal) => Promise<boolean>;
  private readonly verifiedChannels = new Set<string>();

  constructor(options: {
    token: string;
    guildId: string;
    botUserId: () => string;
    /** History-access check; absent means history evidence is never trusted. */
    canReadHistory?: (channelId: string, signal: AbortSignal) => Promise<boolean>;
    rest?: AnnouncementRest;
  }) {
    this.readBotUserId = options.botUserId;
    this.guildId = options.guildId;
    this.canReadHistory = options.canReadHistory ?? (async () => false);
    this.rest =
      options.rest ??
      new REST({ retries: 0, rejectOnRateLimit: () => true }).setToken(options.token);
  }

  get botUserId(): string {
    return this.readBotUserId();
  }

  async send(
    channel: string,
    body: AnnouncementBody,
    signal: AbortSignal,
    fence?: () => void,
  ): Promise<SendResult> {
    try {
      await this.verifyDestination(channel, signal);
    } catch (error) {
      if (error instanceof DestinationError) {
        // The POST was never attempted: non-delivery is proven.
        return error.kind === 'foreign'
          ? { kind: 'not-delivered', permanent: true }
          : { kind: 'not-delivered' };
      }
      throw error;
    }
    // Reassert ownership/privacy/activation after the verification
    // await, immediately before the POST. Fence failures propagate.
    fence?.();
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
    fence?: () => void,
  ): Promise<HistoryPage> {
    await this.verifyDestination(channel, signal);
    if (!(await this.readable(channel, signal)))
      throw new Error('Announcement history access is not readable');
    fence?.();
    const query = new URLSearchParams({ limit: String(HISTORY_PAGE_SIZE) });
    if (before !== undefined) query.set('before', before);
    const page = await this.rest.get(Routes.channelMessages(channel), { query, signal });
    if (!Array.isArray(page)) throw new Error('Discord history response was not a page');
    // Fresh access evidence after the read: a page fetched while
    // access was being revoked may be permission-filtered, so it
    // cannot prove absence, uniqueness or exhaustion.
    if (!(await this.readable(channel, signal)))
      throw new Error('Announcement history access was lost during read');
    // A short page is authoritative exhaustion only with readable
    // history access on both sides of the read (checked above).
    return { messages: page, exhausted: page.length < HISTORY_PAGE_SIZE };
  }

  /** History-access check bounded by the caller's abort deadline. */
  private async readable(channel: string, signal: AbortSignal): Promise<boolean> {
    let onAbort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error('Announcement history access check aborted'));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([this.canReadHistory(channel, signal), aborted]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private async verifyDestination(channel: string, signal: AbortSignal): Promise<void> {
    if (this.verifiedChannels.has(channel)) return;
    let fetched: unknown;
    try {
      fetched = await this.rest.get(Routes.channel(channel), { signal });
    } catch {
      throw new DestinationError('unverifiable');
    }
    const guildId =
      typeof fetched === 'object' && fetched !== null
        ? (fetched as { guild_id?: unknown }).guild_id
        : undefined;
    if (guildId !== this.guildId) throw new DestinationError('foreign');
    this.verifiedChannels.add(channel);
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
  // Network failure, abort, an unreadable error body (status lost by
  // the REST layer — see the module limitation), or anything
  // unrecognised: the POST may have landed. Ambiguous by definition.
  return { kind: 'unknown' };
}
