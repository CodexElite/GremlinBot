/**
 * Twitch token lifecycle — PLACEHOLDER for Phase 0.
 * Phase 2 implements the full lifecycle (Spec §6, Addendum §A4): authorization
 * code flow with single-use hashed state (≥32 bytes), exact redirect match,
 * 127.0.0.1-only temporary loopback callback, 5-minute timeout, atomic
 * refresh with rotation handling, hourly validation, revocation, and the
 * encrypted protected token store (twitch_tokens). Credentials are never
 * entered through Discord (R2-004.5).
 *
 * Nothing in Phase 0 reads, writes, or logs a token.
 */
export class TwitchAuth {
  async authorize(): Promise<never> {
    throw new Error('Twitch OAuth setup is not implemented in Phase 0 (planned for Phase 2).');
  }
}
