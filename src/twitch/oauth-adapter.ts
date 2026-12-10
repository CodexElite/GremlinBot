import { z } from 'zod';
import type { Clock } from '../core/clock.js';
import { RefreshNotConsumed, type OAuthProvider } from './auth.js';
import { fetchTransport, parseJsonBody, type HttpTransport } from './http-transport.js';

/**
 * Production Twitch OAuth adapter (https://dev.twitch.tv/docs/authentication).
 *
 * Wire normalization lives here, before domain validation: Twitch returns
 * `access_token` / `refresh_token` / `expires_in` / `scope`, while the
 * domain expects a camelCase pair with an absolute expiry. Expiry is
 * computed from `expires_in` with the injected clock, never a wall-clock
 * read, so tests and the auth lifecycle share one time source.
 *
 * Credential hygiene: client secret and tokens travel only in request
 * bodies/headers to the fixed Twitch hosts below. Nothing is logged, and
 * errors carry no response content.
 */

const TOKEN_URL = 'https://id.twitch.tv/oauth2/token';
const REVOKE_URL = 'https://id.twitch.tv/oauth2/revoke';
const VALIDATE_URL = 'https://id.twitch.tv/oauth2/validate';
const SUBSCRIPTIONS_URL = 'https://api.twitch.tv/helix/eventsub/subscriptions';

/** Twitch user tokens live ~4 hours; reject absurd lifetimes as malformed. */
const MAX_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60;

const tokenWireSchema = z.object({
  access_token: z.string().min(1).max(512),
  refresh_token: z.string().min(1).max(512),
  expires_in: z.number().int().positive().max(MAX_EXPIRES_IN_SECONDS),
  // Token responses carry `scope` as an array; some Twitch surfaces use a
  // space-delimited string. Accept both shapes, normalize to an array.
  scope: z.union([z.array(z.string().max(128)).max(64), z.string().max(4096)]).optional(),
});

const validateWireSchema = z.object({
  client_id: z.string().min(1).max(128),
  user_id: z.string().min(1).max(128),
  scopes: z.array(z.string().max(128)).max(64).optional(),
});

const appTokenWireSchema = z.object({
  access_token: z.string().min(1).max(512),
  expires_in: z.number().int().positive().max(MAX_EXPIRES_IN_SECONDS),
});

const subscriptionsWireSchema = z.object({
  data: z
    .array(
      z.object({
        status: z.string().max(64),
        condition: z.object({ broadcaster_user_id: z.string().max(128).optional() }).loose(),
      }),
    )
    .max(100),
  pagination: z.object({ cursor: z.string().max(512).optional() }).optional(),
});

interface OAuthAdapterOptions {
  clientId: string;
  clientSecret: string;
  broadcasterId: string;
  clock: Clock;
  transport?: HttpTransport;
}

function normalizeScopes(scope: string[] | string | undefined): string[] {
  if (scope === undefined) return [];
  if (Array.isArray(scope)) return scope;
  return scope.split(' ').filter((value) => value !== '');
}

export class TwitchOAuthAdapter implements OAuthProvider {
  private readonly transport: HttpTransport;

  constructor(private readonly options: OAuthAdapterOptions) {
    this.transport = options.transport ?? fetchTransport;
  }

  private async tokenRequest(
    form: Record<string, string>,
    signal: AbortSignal,
  ): Promise<{ status: number; body: unknown }> {
    const response = await this.transport(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.options.clientId,
        client_secret: this.options.clientSecret,
        ...form,
      }).toString(),
      signal,
    });
    return { status: response.status, body: parseJsonBody(response.text) };
  }

  private normalizePair(body: unknown): unknown {
    const parsed = tokenWireSchema.safeParse(body);
    if (!parsed.success) throw new Error('Invalid Twitch token response');
    return {
      accessToken: parsed.data.access_token,
      refreshToken: parsed.data.refresh_token,
      expiresAt: this.options.clock.now() + parsed.data.expires_in * 1000,
      scopes: normalizeScopes(parsed.data.scope),
    };
  }

  async exchange(
    request: { code: string; verifier: string; redirectUri: string },
    signal: AbortSignal,
  ): Promise<unknown> {
    const { status, body } = await this.tokenRequest(
      {
        code: request.code,
        grant_type: 'authorization_code',
        redirect_uri: request.redirectUri,
        code_verifier: request.verifier,
      },
      signal,
    );
    if (status !== 200) throw new Error('Twitch code exchange was rejected');
    return this.normalizePair(body);
  }

  async refresh(refreshToken: string, signal: AbortSignal): Promise<unknown> {
    const { status, body } = await this.tokenRequest(
      { grant_type: 'refresh_token', refresh_token: refreshToken },
      signal,
    );
    if (status !== 200) {
      // RefreshNotConsumed is reserved for definitive proof the refresh
      // token was neither consumed nor replaced: Twitch rejected the
      // client authentication itself, so the grant was never touched.
      // An invalid/expired refresh token is the opposite — the old pair
      // is dead and the lifecycle must require reauthorization.
      const message =
        typeof body === 'object' && body !== null && 'message' in body
          ? String((body as { message: unknown }).message)
          : '';
      if (
        (status === 400 || status === 401) &&
        /invalid client|client authentication/i.test(message)
      )
        throw new RefreshNotConsumed();
      throw new Error('Twitch token refresh was rejected');
    }
    return this.normalizePair(body);
  }

  async validate(accessToken: string, signal: AbortSignal): Promise<unknown> {
    const response = await this.transport(VALIDATE_URL, {
      method: 'GET',
      headers: { Authorization: `OAuth ${accessToken}` },
      signal,
    });
    // 401 is definitive: the token is not valid. The lifecycle treats a
    // null validation as "refresh", never as identity evidence.
    if (response.status === 401) return null;
    if (response.status !== 200) throw new Error('Twitch token validation failed');
    const parsed = validateWireSchema.safeParse(parseJsonBody(response.text));
    if (!parsed.success) throw new Error('Invalid Twitch validation response');
    return {
      clientId: parsed.data.client_id,
      broadcasterId: parsed.data.user_id,
      scopes: parsed.data.scopes ?? [],
    };
  }

  async revoke(accessToken: string, signal: AbortSignal): Promise<boolean> {
    const response = await this.transport(REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.options.clientId,
        token: accessToken,
      }).toString(),
      signal,
    });
    // Twitch returns 200 when the token is revoked (including already
    // invalid tokens). Anything else leaves cleanup unconfirmed and the
    // durable local block standing.
    return response.status === 200;
  }

  /**
   * Evidence that no enabled EventSub subscription remains for the
   * broadcaster. The user token is already revoked at this point, so this
   * uses a short-lived app access token (client credentials, no user
   * grant, never persisted) to list this client's subscriptions.
   * WebSocket subscriptions are session-bound and Twitch disables them on
   * disconnect; only an `enabled` subscription counts as not cleared.
   */
  async subscriptionsCleared(signal: AbortSignal): Promise<boolean> {
    const { status, body } = await this.tokenRequest({ grant_type: 'client_credentials' }, signal);
    if (status !== 200) return false;
    const appToken = appTokenWireSchema.safeParse(body);
    if (!appToken.success) return false;
    let cursor: string | undefined;
    // Bounded pagination: an unbounded cursor chain is not evidence.
    for (let page = 0; page < 10; page += 1) {
      const url = new URL(SUBSCRIPTIONS_URL);
      url.searchParams.set('first', '100');
      if (cursor !== undefined) url.searchParams.set('after', cursor);
      const response = await this.transport(url.href, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${appToken.data.access_token}`,
          'Client-Id': this.options.clientId,
        },
        signal,
      });
      if (response.status !== 200) return false;
      const parsed = subscriptionsWireSchema.safeParse(parseJsonBody(response.text));
      if (!parsed.success) return false;
      const remaining = parsed.data.data.some(
        (row) =>
          row.status === 'enabled' &&
          row.condition.broadcaster_user_id === this.options.broadcasterId,
      );
      if (remaining) return false;
      cursor = parsed.data.pagination?.cursor;
      if (cursor === undefined || cursor === '') return true;
    }
    return false;
  }
}
