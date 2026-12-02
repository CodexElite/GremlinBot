/**
 * Twitch token lifecycle — placeholder, not implemented.
 * Phase 2 implements the full lifecycle (Spec §6, Addendum §A4): authorization
 * code flow with single-use hashed state (≥32 bytes), exact redirect match,
 * 127.0.0.1-only temporary loopback callback, 5-minute timeout, atomic
 * refresh with rotation handling, hourly validation, revocation, and the
 * encrypted protected token store (twitch_tokens). Credentials are never
 * entered through Discord (R2-004.5).
 *
 * Do not use this class yet: it holds no token and performs no OAuth step.
 * Nothing in this module reads, writes, or logs a token — every method
 * throws until Phase 2 implements it.
 */
/**
 * Twitch OAuth token lifecycle (placeholder — not implemented).
 *
 * Phase 2 implements the full lifecycle described in the module header.
 * Until then this class holds no tokens and performs no OAuth step, so no
 * caller can mistake it for a working auth flow.
 */
export class TwitchAuth {
  /**
   * Starts the Twitch OAuth authorization flow.
   *
   * Not implemented: always throws. Phase 2 implements the authorization
   * code flow (single-use hashed state, loopback callback, 5-minute
   * timeout) — do not call this expecting a token before then.
   */
  async authorize(): Promise<never> {
    throw new Error('Twitch OAuth setup is not implemented in Phase 0 (planned for Phase 2).');
  }
}
