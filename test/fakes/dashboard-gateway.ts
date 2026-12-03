import { DiscordAPIError } from 'discord.js';
import { LockLostError } from '../../src/core/errors.js';
import type {
  ApiMessageShape,
  ChannelAccess,
  ChannelSearchResult,
  DashboardGateway,
  DashboardMessageBody,
} from '../../src/discord/gateway.js';
import { DASHBOARD_MARKER } from '../../src/discord/components/index.js';

/**
 * In-memory fake DashboardGateway for lifecycle/dispatcher tests.
 * No Discord call, no network: channels are maps of messages, and
 * failures are scripted per operation. A fetch of an unknown ID
 * returns null (authoritative absence, 10008); a delete of an
 * unknown ID throws a DiscordAPIError with code 10008, like the real
 * API. All other scripted failures throw plain Errors (ambiguous).
 *
 * P1-R13 behaviours modelled here: sends with the same nonce
 * deduplicate (the second send returns the first message, no new
 * message), and searchChannel honours the isAlive callback.
 *
 * Issue #14 lesson (P1-R25): by default this fake returns EXACTLY
 * what was sent — the outbound shape. The real Discord API does not:
 * a GET-message response returns every component with a
 * Discord-assigned sequential `id`, and may materialise the
 * documented defaults the builder omits (`disabled: false` on
 * buttons, `spoiler: false` on containers). The echo hid a real
 * hash mismatch for the whole of Phase 1 — every tick PATCHed an
 * unchanged dashboard. Set `discordShapedResponses = true` to make
 * reads return the Discord response shape (see
 * toDiscordResponseShape); reconciliation tests must use it.
 */

export type FakeOp = 'fetch' | 'send' | 'edit' | 'delete' | 'search' | 'access';

export interface FakeCall {
  op: FakeOp;
  channelId: string;
  messageId?: string;
}

/**
 * Builds the error the real Discord API returns for an unknown message
 * (code 10008), so tests exercise the 10008 vs other-error branches
 * against the same shape production code sees.
 */
export function unknownMessageError(): DiscordAPIError {
  return new DiscordAPIError(
    { code: 10008, message: 'Unknown Message' },
    10008,
    404,
    'DELETE',
    'https://discord.com/api/v10/channels/0/messages/0',
    { body: undefined, files: undefined },
  );
}

/** A bot-authored Components V2 dashboard message shape. */
export function dashboardMessageShape(
  id: string,
  channelId: string,
  botUserId: string,
  opts: { title?: string; timestamp?: string } = {},
): ApiMessageShape {
  return {
    id,
    channel_id: channelId,
    author: { id: botUserId },
    timestamp: opts.timestamp ?? '2026-12-02T20:00:00.000Z',
    components: [
      {
        type: 17,
        components: [
          { type: 10, content: opts.title ?? '# Saber Lounge' },
          { type: 10, content: DASHBOARD_MARKER },
        ],
      },
    ],
  };
}

/**
 * Model what Discord's GET-message response returns for a Components
 * V2 message (Issue #14, P1-R25). Per the Discord component reference,
 * every component carries an `id`, generated sequentially when the
 * sender leaves it empty — the bot's builders never send one, so the
 * response assigns them (documented order is an implementation
 * detail; depth-first here is a faithful stand-in, and the exact
 * numbering does not matter — any `id` breaks the unnormalised
 * compare). The reference also documents the defaulted booleans the
 * builder omits, so they are materialised too: `disabled: false` on
 * buttons (type 2), `spoiler: false` on containers (type 17). The
 * input is never mutated; a fresh structure is returned.
 */
export function toDiscordResponseShape(components: unknown): unknown {
  let nextId = 1;
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === 'object') {
      const rec = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      if (typeof rec['type'] === 'number') out['id'] = nextId++;
      for (const key of Object.keys(rec)) out[key] = walk(rec[key]);
      if (rec['type'] === 2) out['disabled'] = false;
      if (rec['type'] === 17) out['spoiler'] = false;
      return out;
    }
    return value;
  };
  return walk(components);
}

export class FakeDashboardGateway implements DashboardGateway {
  readonly botUserId: string;
  /** channelId -> messages, oldest first. */
  readonly channels = new Map<string, ApiMessageShape[]>();
  readonly calls: FakeCall[] = [];
  /** One-shot scripted failure per operation (consumed on use). */
  private readonly failures = new Map<FakeOp, Error>();
  /** When true, the next search reports incomplete (cap hit). */
  searchIncomplete = false;
  /**
   * When true, the next edit applies the new components and THEN
   * throws an ambiguous error — the applied-but-timeout case (P1-R13):
   * the server accepted the PATCH but the response was lost. The
   * lifecycle must notice the live payload already matches on the
   * next cycle instead of blindly retrying the edit.
   */
  editAppliesThenFails = false;
  /**
   * When true, the next send creates the message and THEN throws an
   * ambiguous error — the applied-but-timeout case for creates
   * (P1-R10/R12/R13 follow-up): the server accepted the POST but the
   * response was lost. The next cycle must ADOPT the created message
   * (clearing the create-intent gates) instead of creating a second
   * one.
   */
  sendAppliesThenFails = false;
  /** Per-channel access; default is full access everywhere. */
  private readonly access = new Map<string, ChannelAccess>();
  /** nonce -> the message it created (P1-R13 dedup). */
  private readonly nonceToId = new Map<string, string>();
  /**
   * When true, reads (fetchMessage, searchChannel) return components
   * in Discord's response shape (see toDiscordResponseShape) instead
   * of the outbound echo. Sends and edits still store the outbound
   * shape — Discord stores what was sent; the enrichment happens on
   * read, like the real API. Off by default so existing tests keep
   * their echo semantics; reconciliation tests (P1-R25) must turn it
   * on, because the echo is exactly what hid Issue #14.
   */
  discordShapedResponses = false;
  private nextId = 1000;
  private timestampMs = Date.UTC(2026, 11, 2, 20, 0, 0);

  constructor(botUserId: string) {
    this.botUserId = botUserId;
  }

  /** Script a one-shot failure for the next call of `op`. */
  failNext(op: FakeOp, error: Error): void {
    this.failures.set(op, error);
  }

  /** Override the bot's permissions in one channel. */
  setChannelAccess(channelId: string, access: ChannelAccess): void {
    this.access.set(channelId, access);
  }

  /** Seed an existing message in a channel (oldest-first order). */
  seed(channelId: string, message: ApiMessageShape): void {
    const list = this.channels.get(channelId) ?? [];
    list.push(message);
    this.channels.set(channelId, list);
  }

  /** All messages currently in a channel, oldest first. */
  messagesIn(channelId: string): ApiMessageShape[] {
    return [...(this.channels.get(channelId) ?? [])];
  }

  /** Recorded calls for one operation, in call order. */
  callsOf(op: FakeOp): FakeCall[] {
    return this.calls.filter((call) => call.op === op);
  }

  /**
   * Apply an edit directly to the stored message, as if a timed-out
   * edit had landed server-side (P1-R13 applied-but-timeout test).
   * The caller then checks the lifecycle notices the live payload
   * already matches instead of blindly retrying.
   */
  applyEdit(channelId: string, messageId: string, components: unknown[]): void {
    const list = this.channels.get(channelId) ?? [];
    const index = list.findIndex((m) => m.id === messageId);
    if (index === -1) throw unknownMessageError();
    const existing = list[index];
    if (existing === undefined) throw unknownMessageError();
    list[index] = { ...existing, components };
  }

  private takeFailure(op: FakeOp): Error | undefined {
    const error = this.failures.get(op);
    if (error !== undefined) this.failures.delete(op);
    return error;
  }

  private nextTimestamp(): string {
    this.timestampMs += 1000;
    return new Date(this.timestampMs).toISOString();
  }

  async fetchMessage(channelId: string, messageId: string): Promise<ApiMessageShape | null> {
    this.calls.push({ op: 'fetch', channelId, messageId });
    const failure = this.takeFailure('fetch');
    if (failure !== undefined) throw failure;
    const found = (this.channels.get(channelId) ?? []).find((m) => m.id === messageId);
    if (found === undefined) return null;
    const copy = { ...found };
    if (this.discordShapedResponses) {
      copy.components = toDiscordResponseShape(found.components) as ApiMessageShape['components'];
    }
    return copy;
  }

  async sendMessage(
    channelId: string,
    body: DashboardMessageBody,
  ): Promise<{ id: string; channelId: string }> {
    this.calls.push({ op: 'send', channelId });
    const failure = this.takeFailure('send');
    if (failure !== undefined) throw failure;
    // P1-R13 nonce dedup: a retried send with the same nonce returns
    // the original message while it still exists — no duplicate.
    if (body.nonce !== undefined) {
      const existingId = this.nonceToId.get(body.nonce);
      if (existingId !== undefined) {
        const stillThere = (this.channels.get(channelId) ?? []).some((m) => m.id === existingId);
        if (stillThere) return { id: existingId, channelId };
      }
    }
    const id = String(this.nextId++);
    const message: ApiMessageShape = {
      id,
      channel_id: channelId,
      author: { id: this.botUserId },
      timestamp: this.nextTimestamp(),
      components: body.components,
    };
    const list = this.channels.get(channelId) ?? [];
    list.push(message);
    this.channels.set(channelId, list);
    if (body.nonce !== undefined) this.nonceToId.set(body.nonce, id);
    if (this.sendAppliesThenFails) {
      this.sendAppliesThenFails = false;
      throw new Error('send response lost');
    }
    return { id, channelId };
  }

  async editMessage(
    channelId: string,
    messageId: string,
    body: DashboardMessageBody,
  ): Promise<void> {
    this.calls.push({ op: 'edit', channelId, messageId });
    const failure = this.takeFailure('edit');
    if (failure !== undefined) throw failure;
    const list = this.channels.get(channelId) ?? [];
    const index = list.findIndex((m) => m.id === messageId);
    if (index === -1) throw unknownMessageError();
    const existing = list[index];
    if (existing === undefined) throw unknownMessageError();
    list[index] = { ...existing, components: body.components };
    if (this.editAppliesThenFails) {
      this.editAppliesThenFails = false;
      throw new Error('edit response lost');
    }
  }

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    this.calls.push({ op: 'delete', channelId, messageId });
    const failure = this.takeFailure('delete');
    if (failure !== undefined) throw failure;
    const list = this.channels.get(channelId) ?? [];
    const index = list.findIndex((m) => m.id === messageId);
    if (index === -1) throw unknownMessageError();
    list.splice(index, 1);
  }

  async searchChannel(
    channelId: string,
    opts?: { isAlive?: () => boolean },
  ): Promise<ChannelSearchResult> {
    this.calls.push({ op: 'search', channelId });
    const failure = this.takeFailure('search');
    if (failure !== undefined) throw failure;
    // P1-R13: the isAlive check runs before the (single, in-memory)
    // page, like the real gateway's per-page check.
    if (opts?.isAlive !== undefined && !opts.isAlive()) {
      throw new LockLostError('Instance lock ownership lost during channel search.', {
        epoch: null,
      });
    }
    // Newest first, like the real API.
    const messages = [...(this.channels.get(channelId) ?? [])].reverse();
    if (this.discordShapedResponses) {
      return {
        messages: messages.map((m) => ({
          ...m,
          components: toDiscordResponseShape(m.components) as ApiMessageShape['components'],
        })),
        complete: !this.searchIncomplete,
      };
    }
    return { messages, complete: !this.searchIncomplete };
  }

  async checkChannelAccess(channelId: string): Promise<ChannelAccess> {
    this.calls.push({ op: 'access', channelId });
    const failure = this.takeFailure('access');
    if (failure !== undefined) throw failure;
    return this.access.get(channelId) ?? { canView: true, canReadHistory: true, canSend: true };
  }
}
