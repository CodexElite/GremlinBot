import { describe, expect, it } from 'vitest';
import {
  DiscordAPIError,
  PermissionFlagsBits,
  PermissionsBitField,
  Routes,
  type APIMessage,
  type Client,
} from 'discord.js';
import { LockLostError } from '../../src/core/errors.js';
import {
  DiscordDashboardGateway,
  describeDiscordError,
  isUnknownMessage,
  MAX_SEARCH_PAGES,
  SEARCH_PAGE_SIZE,
} from '../../src/discord/gateway.js';
import { DASHBOARD_MARKER } from '../../src/discord/components/index.js';

/**
 * Real-gateway tests (Issue #9, P1-R14): the production
 * DiscordDashboardGateway against a mocked discord.js client — the
 * REST calls are recorded, never sent. No live Discord required.
 * Covers the raw-REST body shape (allowed_mentions, nonce), 10008 vs
 * other errors, pagination and the 1000-message cap, per-page epoch
 * checks, and permission resolution.
 */

const BOT_ID = '999999999999999999';
const CHANNEL_ID = '666666666666666666';
const MESSAGE_ID = '1000';

function discordError(code: number, status: number): DiscordAPIError {
  return new DiscordAPIError(
    { code, message: `Discord error ${code}` },
    code,
    status,
    'GET',
    'https://discord.com/api/v10/channels/0/messages/0',
    { body: undefined, files: undefined },
  );
}

function apiMessage(id: string): APIMessage {
  return {
    id,
    channel_id: CHANNEL_ID,
    author: { id: BOT_ID, username: 'bot' } as APIMessage['author'],
    timestamp: '2026-12-07T17:00:00.000Z',
    components: [],
  } as APIMessage;
}

interface RestCall {
  method: 'get' | 'post' | 'patch' | 'delete';
  route: string;
  body?: unknown;
  query?: URLSearchParams;
}

interface MockClientOptions {
  userId?: string | null;
  /** Scripted GET responses, in call order (a function receives the
   * call index). Anything not scripted throws. */
  getResponses?: ((call: RestCall) => unknown)[];
  postResponse?: unknown;
  /** channels.fetch result: 'text' (full perms), 'no-send',
   * 'non-text', 'no-perms-fn', or a thrown error. */
  channelKind?: 'text' | 'no-send' | 'non-text' | 'no-perms-fn' | Error;
}

function buildMockClient(opts: MockClientOptions = {}): { client: Client; calls: RestCall[] } {
  const calls: RestCall[] = [];
  const getResponses = opts.getResponses ?? [];
  let getIndex = 0;
  const rest = {
    get: async (route: string, options?: { query?: URLSearchParams }) => {
      const call: RestCall = { method: 'get', route, query: options?.query };
      calls.push(call);
      const responder = getResponses[getIndex];
      getIndex += 1;
      if (responder === undefined) throw new Error(`unexpected GET #${getIndex}: ${route}`);
      return responder(call);
    },
    post: async (route: string, options?: { body?: unknown }) => {
      calls.push({ method: 'post', route, body: options?.body });
      if (opts.postResponse === undefined) throw new Error('unexpected POST');
      return opts.postResponse;
    },
    patch: async (route: string, options?: { body?: unknown }) => {
      calls.push({ method: 'patch', route, body: options?.body });
      return undefined;
    },
    delete: async (route: string) => {
      calls.push({ method: 'delete', route });
      return undefined;
    },
  };
  const user = opts.userId === null ? null : { id: opts.userId ?? BOT_ID };
  const channels = {
    fetch: async (_channelId: string) => {
      const kind = opts.channelKind ?? 'text';
      if (kind instanceof Error) throw kind;
      if (kind === 'non-text') {
        return { isTextBased: () => false } as unknown as ReturnType<
          Client['channels']['fetch']
        > extends Promise<infer T>
          ? T
          : never;
      }
      const bits =
        kind === 'no-send'
          ? PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory
          : PermissionFlagsBits.ViewChannel |
            PermissionFlagsBits.ReadMessageHistory |
            PermissionFlagsBits.SendMessages;
      const channel = {
        isTextBased: () => true,
        permissionsFor: (_user: unknown) => new PermissionsBitField(bits),
      };
      if (kind === 'no-perms-fn') {
        delete (channel as Record<string, unknown>).permissionsFor;
      }
      return channel as unknown as Awaited<ReturnType<Client['channels']['fetch']>>;
    },
  };
  const client = { user, rest, channels } as unknown as Client;
  return { client, calls };
}

const DASHBOARD_BODY = {
  flags: 32768,
  components: [{ type: 17, components: [{ type: 10, content: DASHBOARD_MARKER }] }],
  allowed_mentions: { parse: [] as const },
};

describe('DiscordDashboardGateway — send / fetch / delete (P1-R13, P1-R14)', () => {
  it('send posts the raw body with allowed_mentions, flags, components, nonce and enforce_nonce', async () => {
    const { client, calls } = buildMockClient({
      postResponse: apiMessage(MESSAGE_ID),
    });
    const gateway = new DiscordDashboardGateway(client);
    const sent = await gateway.sendMessage(CHANNEL_ID, {
      ...DASHBOARD_BODY,
      nonce: 'abc123nonce',
    });
    expect(sent).toEqual({ id: MESSAGE_ID, channelId: CHANNEL_ID });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      method: 'post',
      route: Routes.channelMessages(CHANNEL_ID),
      body: {
        ...DASHBOARD_BODY,
        nonce: 'abc123nonce',
        enforce_nonce: true,
      },
    });
  });

  it('send without a nonce sends no enforce_nonce', async () => {
    const { client, calls } = buildMockClient({
      postResponse: apiMessage(MESSAGE_ID),
    });
    const gateway = new DiscordDashboardGateway(client);
    await gateway.sendMessage(CHANNEL_ID, DASHBOARD_BODY);
    const body = calls[0]?.body as Record<string, unknown>;
    expect(body).not.toHaveProperty('enforce_nonce');
    expect(body).not.toHaveProperty('nonce');
  });

  it('fetch returns null on 10008 and throws on other errors', async () => {
    const { client } = buildMockClient({
      getResponses: [
        () => {
          throw discordError(10008, 404);
        },
        () => {
          throw discordError(10003, 404);
        },
        () => {
          throw new Error('socket hang up');
        },
      ],
    });
    const gateway = new DiscordDashboardGateway(client);
    expect(await gateway.fetchMessage(CHANNEL_ID, MESSAGE_ID)).toBeNull();
    await expect(gateway.fetchMessage(CHANNEL_ID, MESSAGE_ID)).rejects.toMatchObject({
      code: 10003,
    });
    await expect(gateway.fetchMessage(CHANNEL_ID, MESSAGE_ID)).rejects.toThrow('socket hang up');
  });

  it('delete throws on 10008 (the caller treats it as confirmed absence)', async () => {
    const { client } = buildMockClient({});
    // The mock's delete never throws — replace it with a 10008 throw.
    const gateway = new DiscordDashboardGateway(client);
    (client.rest as unknown as { delete: () => Promise<never> }).delete = async () => {
      throw discordError(10008, 404);
    };
    await expect(gateway.deleteMessage(CHANNEL_ID, MESSAGE_ID)).rejects.toSatisfy(
      (error: unknown) => isUnknownMessage(error),
    );
  });

  it('botUserId throws when the client is not logged in', () => {
    const { client } = buildMockClient({ userId: null });
    const gateway = new DiscordDashboardGateway(client);
    expect(() => gateway.botUserId).toThrow('not logged in');
  });
});

describe('DiscordDashboardGateway — search pagination (P1-21, P1-R13)', () => {
  function pageMessages(count: number, start: number): APIMessage[] {
    return Array.from({ length: count }, (_, i) => apiMessage(String(2000 + start + i)));
  }

  it('pages newest-first until a short page, passing `before` between pages', async () => {
    const { client, calls } = buildMockClient({
      getResponses: [() => pageMessages(100, 0), () => pageMessages(50, 100)],
    });
    const gateway = new DiscordDashboardGateway(client);
    const result = await gateway.searchChannel(CHANNEL_ID);
    expect(result.messages).toHaveLength(150);
    expect(result.complete).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.query?.get('limit')).toBe(String(SEARCH_PAGE_SIZE));
    expect(calls[0]?.query?.get('before')).toBeNull();
    // Page 2 continues before the last message of page 1.
    expect(calls[1]?.query?.get('before')).toBe('2099');
  });

  it('hitting the 10-page cap with full pages is incomplete (1000-message bound)', async () => {
    const { client, calls } = buildMockClient({
      getResponses: Array.from(
        { length: MAX_SEARCH_PAGES },
        (_, page) => () => pageMessages(100, page * 100),
      ),
    });
    const gateway = new DiscordDashboardGateway(client);
    const result = await gateway.searchChannel(CHANNEL_ID);
    expect(result.messages).toHaveLength(1000);
    expect(result.complete).toBe(false);
    expect(calls).toHaveLength(MAX_SEARCH_PAGES);
  });

  it('an isAlive failure mid-pagination throws LockLostError and stops paging', async () => {
    const { client, calls } = buildMockClient({
      getResponses: [() => pageMessages(100, 0), () => pageMessages(100, 100)],
    });
    const gateway = new DiscordDashboardGateway(client);
    let checks = 0;
    const isAlive = (): boolean => {
      checks += 1;
      return checks <= 2;
    };
    await expect(gateway.searchChannel(CHANNEL_ID, { isAlive })).rejects.toBeInstanceOf(
      LockLostError,
    );
    // Two pages fetched, then the third check failed before page 3.
    expect(calls).toHaveLength(2);
    expect(checks).toBe(3);
  });
});

describe('DiscordDashboardGateway — checkChannelAccess (P1-R12, P1-R13)', () => {
  it('full permissions resolve to all-true', async () => {
    const { client } = buildMockClient({ channelKind: 'text' });
    const gateway = new DiscordDashboardGateway(client);
    expect(await gateway.checkChannelAccess(CHANNEL_ID)).toEqual({
      canView: true,
      canReadHistory: true,
      canSend: true,
    });
  });

  it('missing SendMessages resolves canSend false', async () => {
    const { client } = buildMockClient({ channelKind: 'no-send' });
    const gateway = new DiscordDashboardGateway(client);
    expect(await gateway.checkChannelAccess(CHANNEL_ID)).toEqual({
      canView: true,
      canReadHistory: true,
      canSend: false,
    });
  });

  it('unknown channel (10003) and Missing Access (50001) resolve to no access, not a throw', async () => {
    for (const code of [10003, 50001]) {
      const { client } = buildMockClient({ channelKind: discordError(code, 404) });
      const gateway = new DiscordDashboardGateway(client);
      expect(await gateway.checkChannelAccess(CHANNEL_ID)).toEqual({
        canView: false,
        canReadHistory: false,
        canSend: false,
      });
    }
  });

  it('a non-text channel resolves to no access', async () => {
    const { client } = buildMockClient({ channelKind: 'non-text' });
    const gateway = new DiscordDashboardGateway(client);
    expect(await gateway.checkChannelAccess(CHANNEL_ID)).toEqual({
      canView: false,
      canReadHistory: false,
      canSend: false,
    });
  });

  it('a channel without permissionsFor resolves to no access', async () => {
    const { client } = buildMockClient({ channelKind: 'no-perms-fn' });
    const gateway = new DiscordDashboardGateway(client);
    expect(await gateway.checkChannelAccess(CHANNEL_ID)).toEqual({
      canView: false,
      canReadHistory: false,
      canSend: false,
    });
  });
});

describe('describeDiscordError (P1-R14)', () => {
  it('reports a Discord error as code + status only', () => {
    expect(describeDiscordError(discordError(10008, 404))).toBe(
      'Discord API error 10008 (HTTP 404)',
    );
  });

  it('never returns a raw error message (it may contain a URL or token)', () => {
    const error = new Error('getaddrinfo ENOTFOUND https://discord.com/api/v10/secret');
    expect(describeDiscordError(error)).toBe('unknown error');
    expect(describeDiscordError(error)).not.toContain('discord.com');
  });

  it('reports a safe Node-style error code', () => {
    const error = new Error('socket hang up') as Error & { code: string };
    error.code = 'ECONNRESET';
    expect(describeDiscordError(error)).toBe('network error (ECONNRESET)');
  });
});
