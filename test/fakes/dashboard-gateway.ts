import { DiscordAPIError } from 'discord.js';
import type {
  ApiMessageShape,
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
 */

export type FakeOp = 'fetch' | 'send' | 'edit' | 'delete' | 'search';

export interface FakeCall {
  op: FakeOp;
  channelId: string;
  messageId?: string;
}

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

export class FakeDashboardGateway implements DashboardGateway {
  readonly botUserId: string;
  /** channelId -> messages, oldest first. */
  readonly channels = new Map<string, ApiMessageShape[]>();
  readonly calls: FakeCall[] = [];
  /** One-shot scripted failure per operation (consumed on use). */
  private readonly failures = new Map<FakeOp, Error>();
  /** When true, the next search reports incomplete (cap hit). */
  searchIncomplete = false;
  private nextId = 1000;
  private timestampMs = Date.UTC(2026, 11, 2, 20, 0, 0);

  constructor(botUserId: string) {
    this.botUserId = botUserId;
  }

  /** Script a one-shot failure for the next call of `op`. */
  failNext(op: FakeOp, error: Error): void {
    this.failures.set(op, error);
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

  callsOf(op: FakeOp): FakeCall[] {
    return this.calls.filter((call) => call.op === op);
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
    return found === undefined ? null : { ...found };
  }

  async sendMessage(
    channelId: string,
    body: DashboardMessageBody,
  ): Promise<{ id: string; channelId: string }> {
    this.calls.push({ op: 'send', channelId });
    const failure = this.takeFailure('send');
    if (failure !== undefined) throw failure;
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

  async searchChannel(channelId: string): Promise<ChannelSearchResult> {
    this.calls.push({ op: 'search', channelId });
    const failure = this.takeFailure('search');
    if (failure !== undefined) throw failure;
    // Newest first, like the real API.
    const messages = [...(this.channels.get(channelId) ?? [])].reverse();
    return { messages, complete: !this.searchIncomplete };
  }
}
