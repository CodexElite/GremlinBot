import type Database from 'better-sqlite3';
import type { Env } from '../config/env.js';
import type { Clock } from '../core/clock.js';
import { TwitchAuth, type OAuthProvider } from './auth.js';
import { CredentialGuard } from './credential-guard.js';
import type { HttpTransport } from './http-transport.js';
import { TwitchOAuthAdapter } from './oauth-adapter.js';
import { deriveTwitchKey } from './runtime.js';
import { TokenCipher, TwitchTokenStore } from './token-store.js';

/**
 * Owner-run Twitch credential setup (Issue #41, plan decision 1).
 *
 * Runs only from the CLI script, never from Discord or normal startup.
 * The caller must already hold the cross-process publisher exclusion
 * (OS publisher lock), which proves the bot is stopped: a running bot
 * holds that flock for its whole lifetime, and a second setup attempt
 * fails the same way. This module never restarts the bot.
 *
 * Retained-token recovery: revoke commits the durable guard block and
 * clears the stored pair first; the pair retained in memory is used
 * only for the provider revoke call. If provider cleanup is
 * unconfirmed, the block stands, no token remains usable or stored,
 * and reopening requires the owner-recovery flow with a fresh grant —
 * never a retry with retained material.
 */

export type SetupCommand = 'authorize' | 'recover' | 'revoke';

export interface SetupOptions {
  env: Env;
  db: Database.Database;
  clock: Clock;
  guardDir: string;
  /** True only while the caller holds publisher exclusion. */
  exclusionHeld(): boolean;
  /**
   * Complete tombstone/privacy health (canPublish): key present, ledger
   * intact, no unfinished purge, no restore marker. Required to create
   * or recover a grant; local revocation is never obstructed by it.
   */
  privacyHealthy(): boolean;
  present(url: string): void;
  provider?: OAuthProvider;
  transport?: HttpTransport;
}

export async function runTwitchSetup(
  command: SetupCommand,
  options: SetupOptions,
): Promise<{ ok: boolean; message: string }> {
  if (!options.exclusionHeld())
    return {
      ok: false,
      message:
        'Publisher exclusion is not held; stop the bot (and any other setup attempt) before running Twitch setup.',
    };
  if (command !== 'revoke' && !options.privacyHealthy())
    return {
      ok: false,
      message:
        'Privacy health checks are not passing (tombstone key/ledger, unfinished purge or restore marker); resolve them before authorizing Twitch access.',
    };
  const { TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, TWITCH_BROADCASTER_ID, TOKEN_ENCRYPTION_KEY } =
    options.env;
  if (
    TWITCH_CLIENT_ID === undefined ||
    TWITCH_CLIENT_SECRET === undefined ||
    TWITCH_BROADCASTER_ID === undefined ||
    TOKEN_ENCRYPTION_KEY === undefined
  )
    return { ok: false, message: 'Twitch configuration is incomplete; setup cannot run.' };

  const identity = { clientId: TWITCH_CLIENT_ID, broadcasterId: TWITCH_BROADCASTER_ID };
  const { key, keyId } = deriveTwitchKey(TOKEN_ENCRYPTION_KEY);
  const guard = new CredentialGuard(
    options.env.TWITCH_GUARD_DIR ?? options.guardDir,
    key,
    identity,
  );
  const store = new TwitchTokenStore(options.db, new TokenCipher(keyId, key, identity));
  // Single owner process under publisher exclusion: a local queue is the
  // whole exclusion boundary, and it must never nest.
  let queue: Promise<unknown> = Promise.resolve();
  const auth = new TwitchAuth({
    clock: options.clock,
    identity,
    guard,
    store,
    provider:
      options.provider ??
      new TwitchOAuthAdapter({
        clientId: TWITCH_CLIENT_ID,
        clientSecret: TWITCH_CLIENT_SECRET,
        broadcasterId: TWITCH_BROADCASTER_ID,
        clock: options.clock,
        ...(options.transport === undefined ? {} : { transport: options.transport }),
      }),
    exclusive(work) {
      const current = queue.then(work);
      queue = current.catch(() => undefined);
      return current;
    },
    // Revocation must remain possible while privacy health is degraded;
    // grant creation/recovery rechecks full health after every await.
    permitsTwitch: () =>
      options.exclusionHeld() && (command === 'revoke' || options.privacyHealthy()),
  });

  if (command === 'revoke') {
    // No transport is running in the setup process; quiesce is trivially
    // satisfied because publisher exclusion proves the bot is stopped.
    const cleared = await auth.revoke(async () => undefined);
    return cleared
      ? { ok: true, message: 'Twitch grant revoked and provider cleanup confirmed.' }
      : {
          ok: false,
          message:
            'Revocation or cleanup could not be confirmed. Keep Twitch stopped until the durable credential block, local token deletion, and provider cleanup have been verified. Follow the Slice 1 owner-recovery procedure before resuming Twitch operations.',
        };
  }
  await auth.authorize(options.present, command === 'recover' ? 'owner-recovery' : 'initial');
  return {
    ok: true,
    message: 'Twitch grant stored. Start the bot separately when ready; setup does not restart it.',
  };
}
