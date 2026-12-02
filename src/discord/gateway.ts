import { DiscordAPIError, Routes, type APIMessage, type Client } from 'discord.js';

/**
 * Discord port for dashboard operations (Phase 1, Slice 3). A narrow
 * interface over the Discord API so the lifecycle and dispatcher can
 * be tested against a fake gateway with scripted failures — no real
 * Discord call in unit or integration tests.
 *
 * Sends go through the RAW REST API (`client.rest`), not
 * `channel.send()` — the payload builder emits raw REST JSON
 * (`allowed_mentions: { parse: [] }`, never the discord.js camelCase
 * key), and passing that JSON through the client would silently drop
 * the mentions policy (Slice 2 handoff). The gateway is a thin port:
 * it performs the calls and classifies "unknown message" (10008);
 * the dashboard identity rule (P1-31) lives in the dashboard module
 * and is applied by the lifecycle, not here.
 */

/** Raw Discord message JSON, as returned by the REST API. Only the
 * fields the lifecycle reads are kept. */
export interface ApiMessageShape {
  id: string;
  channel_id: string;
  author: { id: string };
  timestamp: string;
  components?: unknown[] | undefined;
}

/** The built dashboard message JSON (Slice 2 payload). Plain JSON
 * already — `ContainerBuilder.toJSON()` output — so it is sent as-is. */
export interface DashboardMessageBody {
  flags: number;
  components: unknown[];
  allowed_mentions: { parse: readonly string[] };
}

export interface ChannelSearchResult {
  /** Fetched messages, newest first (Discord returns newest first). */
  messages: ApiMessageShape[];
  /** False when the page cap was hit with a full last page — the
   * search did NOT complete, so the caller must not treat "no
   * candidate found" as authoritative absence (P1-21). */
  complete: boolean;
}

export interface DashboardGateway {
  /** The bot's own user ID (author check in the identity rule). */
  readonly botUserId: string;
  /**
   * Fetch one message by ID. Returns null when Discord reports
   * Unknown Message (10008) — authoritative absence. Any other
   * failure throws.
   */
  fetchMessage(channelId: string, messageId: string): Promise<ApiMessageShape | null>;
  /** Post a new dashboard message; returns its ID and channel. */
  sendMessage(
    channelId: string,
    body: DashboardMessageBody,
  ): Promise<{ id: string; channelId: string }>;
  /** Edit a message in place. Throws on failure (see isUnknownMessage
   * for the authoritative-absence case). */
  editMessage(channelId: string, messageId: string, body: DashboardMessageBody): Promise<void>;
  /** Delete a message. Throws on failure, including 10008 (the caller
   * treats 10008 as confirmed absence). */
  deleteMessage(channelId: string, messageId: string): Promise<void>;
  /** Page the channel's recent history (newest first) for the
   * recovery search (P1-21). Bounded: at most MAX_SEARCH_PAGES pages
   * of 100; hitting the cap with a full last page is incomplete. */
  searchChannel(channelId: string): Promise<ChannelSearchResult>;
}

/** True when the error is Discord's Unknown Message (10008) — the
 * message does not exist, which is authoritative absence (P1-22). */
export function isUnknownMessage(error: unknown): boolean {
  return error instanceof DiscordAPIError && error.code === 10008;
}

/** Short, safe error summary for logs (code + status only — never a
 * request body or URL, which could carry a token). */
export function describeDiscordError(error: unknown): string {
  if (error instanceof DiscordAPIError) {
    return `Discord API error ${error.code} (HTTP ${error.status})`;
  }
  if (error instanceof Error) return error.message;
  return 'unknown error';
}

/** Recovery-search bound (P1-21): 10 pages × 100 messages. A dedicated
 * dashboard channel is far below this; hitting the cap means the
 * search is incomplete and the caller parks needs_review instead of
 * creating on a guess. */
export const MAX_SEARCH_PAGES = 10;
export const SEARCH_PAGE_SIZE = 100;

function toShape(message: APIMessage): ApiMessageShape {
  return {
    id: message.id,
    channel_id: message.channel_id,
    author: { id: message.author.id },
    timestamp: message.timestamp,
    components: message.components as unknown[] | undefined,
  };
}

export class DiscordDashboardGateway implements DashboardGateway {
  constructor(private readonly client: Client) {}

  get botUserId(): string {
    const id = this.client.user?.id;
    if (id === undefined) {
      throw new Error('Discord client is not logged in (no user).');
    }
    return id;
  }

  async fetchMessage(channelId: string, messageId: string): Promise<ApiMessageShape | null> {
    try {
      const message = (await this.client.rest.get(
        Routes.channelMessage(channelId, messageId),
      )) as APIMessage;
      return toShape(message);
    } catch (error) {
      if (isUnknownMessage(error)) return null;
      throw error;
    }
  }

  async sendMessage(
    channelId: string,
    body: DashboardMessageBody,
  ): Promise<{ id: string; channelId: string }> {
    const message = (await this.client.rest.post(Routes.channelMessages(channelId), {
      body,
    })) as APIMessage;
    return { id: message.id, channelId: message.channel_id };
  }

  async editMessage(
    channelId: string,
    messageId: string,
    body: DashboardMessageBody,
  ): Promise<void> {
    await this.client.rest.patch(Routes.channelMessage(channelId, messageId), { body });
  }

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    await this.client.rest.delete(Routes.channelMessage(channelId, messageId));
  }

  async searchChannel(channelId: string): Promise<ChannelSearchResult> {
    const messages: ApiMessageShape[] = [];
    let before: string | undefined;
    for (let page = 0; page < MAX_SEARCH_PAGES; page += 1) {
      const query = new URLSearchParams({ limit: String(SEARCH_PAGE_SIZE) });
      if (before !== undefined) query.set('before', before);
      const pageMessages = (await this.client.rest.get(Routes.channelMessages(channelId), {
        query,
      })) as APIMessage[];
      for (const message of pageMessages) messages.push(toShape(message));
      if (pageMessages.length < SEARCH_PAGE_SIZE) {
        return { messages, complete: true };
      }
      const last = pageMessages[pageMessages.length - 1];
      if (last === undefined) return { messages, complete: true };
      before = last.id;
    }
    // Cap hit with a full last page: the search did not complete.
    return { messages, complete: false };
  }
}
