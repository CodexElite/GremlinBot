/**
 * Twitch Helix — placeholder, not implemented.
 * Phase 2 implements Get Streams, Get Channel Information, and Get Videos
 * with the user access token (Spec §6). No Helix call is made until then.
 */
/**
 * Twitch Helix API client (placeholder — not implemented).
 *
 * Phase 2 implements Get Streams, Get Channel Information, and Get Videos
 * with the user access token. Until then every method throws — no Helix
 * call is ever made.
 */
export class HelixClient {
  /**
   * Fetches the broadcaster's current streams from Helix.
   *
   * Not implemented: always throws. Phase 2 implements it against Helix
   * with the user access token.
   */
  async getStreams(): Promise<never> {
    throw new Error('Helix is not implemented in Phase 0 (planned for Phase 2).');
  }
}
