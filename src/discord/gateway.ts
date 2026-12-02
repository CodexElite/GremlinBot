import {
  DiscordAPIError,
  PermissionFlagsBits,
  Routes,
  type APIMessage,
  type Client,
} from 'discord.js';
import { LockLostError } from '../core/errors.js';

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
 * already — `ContainerBuilder.toJSON()` output — so it is sent as-is.
 * `nonce` is set by the lifecycle on creates only (P1-R13): a
 * deterministic per-(channel, payload) value, so a retried create
 * deduplicates server-side instead of posting twice. */
export interface DashboardMessageBody {
  flags: number;
  components: unknown[];
  allowed_mentions: { parse: readonly string[] };
  nonce?: string | undefined;
}

/** What the bot may do in a channel, from the channel's own
 * permission overwrite resolution for the bot user. The lifecycle
 * checks this BEFORE searching (a channel without ReadMessageHistory
 * returns empty history — an empty search there proves nothing,
 * P1-R13) and BEFORE any destructive move (P1-R12). */
export interface ChannelAccess {
  canView: boolean;
  canReadHistory: boolean;
  canSend: boolean;
}

export interface ChannelSearchResult {
  /** Fetched messages, newest first (Discord returns newest first). */
  messages: ApiMessageShape[];
  /** False when the page cap was hit with a full last page — the
   * search did NOT complete, so the caller must not treat "no
   * candidate found" as authoritative absence (P1-21). */
  complete: boolean;
}

/**
 * The Discord port every dashboard operation goes through. The
 * lifecycle and dispatcher depend on this interface, not on the real
 * client, so tests run against a fake gateway with scripted failures
 * and no real Discord call. Implementations are thin: they perform
 * the call and classify Unknown Message (10008); the dashboard
 * identity rule (P1-31) is applied by the lifecycle, not here.
 * All methods may throw `LockLostError` (ownership lost mid-call)
 * or a Discord/network error — callers rethrow lock loss first and
 * map the rest to a needs-review outcome, never to a blind retry.
 */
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
   * of 100; hitting the cap with a full last page is incomplete.
   * `isAlive` is checked before EVERY page (P1-R13): ownership can
   * be lost mid-pagination, and a page fetched after loss must not
   * be used. A false check throws LockLostError. */
  searchChannel(
    channelId: string,
    opts?: { isAlive?: () => boolean },
  ): Promise<ChannelSearchResult>;
  /** Resolve the bot's permissions in a channel (P1-R12/R13). An
   * unknown channel (10003) or Missing Access (50001) is reported as
   * no access — fail closed, not a throw. Any other failure throws. */
  checkChannelAccess(channelId: string): Promise<ChannelAccess>;
}

/** True when the error is Discord's Unknown Message (10008) — the
 * message does not exist, which is authoritative absence (P1-22). */
export function isUnknownMessage(error: unknown): boolean {
  return error instanceof DiscordAPIError && error.code === 10008;
}

/** Short, safe error summary for logs and audit detail (code +
 * status only — never a request body or URL, which could carry a
 * token). Non-Discord errors are NEVER summarised from their message
 * (P1-R14): a network error's message can contain a hostname or URL,
 * so only a Node-style error code (a safe token like ECONNRESET) is
 * reported, and anything else is just "unknown error". */
export function describeDiscordError(error: unknown): string {
  if (error instanceof DiscordAPIError) {
    return `Discord API error ${error.code} (HTTP ${error.status})`;
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z0-9_-]+$/.test(code)) {
      return `network error (${code})`;
    }
    return 'unknown error';
  }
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

/**
 * The real gateway: raw REST calls through `client.rest`, so the
 * payload builder's raw JSON (`allowed_mentions`, nonce,
 * `enforce_nonce`) is sent exactly as built. The client is created
 * with REST retries disabled (see `createDiscordClient`) — this class
 * never retries a call itself; a failed call throws and the caller
 * decides (park needs-review, reconcile via search/tick).
 */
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
    // P1-R13: a create carries a nonce with enforce_nonce, so a
    // retried send (same nonce, same author) returns the original
    // message instead of creating a duplicate. Discord checks the
    // nonce for uniqueness only for the past few minutes — the
    // recovery search is the backstop for longer windows.
    const requestBody = body.nonce === undefined ? body : { ...body, enforce_nonce: true };
    const message = (await this.client.rest.post(Routes.channelMessages(channelId), {
      body: requestBody,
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

  async searchChannel(
    channelId: string,
    opts?: { isAlive?: () => boolean },
  ): Promise<ChannelSearchResult> {
    const messages: ApiMessageShape[] = [];
    let before: string | undefined;
    for (let page = 0; page < MAX_SEARCH_PAGES; page += 1) {
      // P1-R13: verify ownership before EACH page, not just at search
      // entry — a takeover mid-pagination must stop the search here.
      if (opts?.isAlive !== undefined && !opts.isAlive()) {
        throw new LockLostError('Instance lock ownership lost during channel search.', {
          epoch: null,
        });
      }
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

  async checkChannelAccess(channelId: string): Promise<ChannelAccess> {
    const noAccess: ChannelAccess = { canView: false, canReadHistory: false, canSend: false };
    let channel: Awaited<ReturnType<Client['channels']['fetch']>>;
    try {
      channel = await this.client.channels.fetch(channelId);
    } catch (error) {
      // Unknown channel / Missing Access: the bot cannot operate
      // there — report no access, fail closed, do not throw.
      if (error instanceof DiscordAPIError && (error.code === 10003 || error.code === 50001)) {
        return noAccess;
      }
      throw error;
    }
    if (channel === null || !channel.isTextBased()) return noAccess;
    const permissionsFor = (
      channel as unknown as {
        permissionsFor?: (
          user: NonNullable<Client['user']>,
        ) => { has: (flag: bigint) => boolean } | null;
      }
    ).permissionsFor;
    if (typeof permissionsFor !== 'function') return noAccess;
    const me = this.client.user;
    if (me === null) throw new Error('Discord client is not logged in (no user).');
    const perms = permissionsFor.call(channel, me);
    if (perms === null) return noAccess;
    return {
      canView: perms.has(PermissionFlagsBits.ViewChannel),
      canReadHistory: perms.has(PermissionFlagsBits.ReadMessageHistory),
      canSend: perms.has(PermissionFlagsBits.SendMessages),
    };
  }
}
