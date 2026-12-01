/**
 * Twitch Helix — PLACEHOLDER for Phase 0.
 * Phase 2 implements Get Streams, Get Channel Information, and Get Videos
 * with the user access token (Spec §6). No Helix call is made in Phase 0.
 */
export class HelixClient {
  async getStreams(): Promise<never> {
    throw new Error('Helix is not implemented in Phase 0 (planned for Phase 2).');
  }
}
