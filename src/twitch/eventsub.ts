/**
 * Twitch EventSub — PLACEHOLDER for Phase 0.
 * Phase 2 implements the WebSocket lifecycle (Spec §6, Addendum §A4):
 * user access token flow, session_welcome / keepalive / reconnect.
 * This stub exists so the module boundary is real and imports resolve, but it
 * makes no network calls and holds no subscriptions. EventSub state is
 * honestly reported as not-implemented by /status.
 */
export const EVENTSUB_STATE = 'not_implemented' as const;

export class EventSubClient {
  get state(): 'not_implemented' {
    return EVENTSUB_STATE;
  }

  get connected(): boolean {
    return false;
  }

  async start(): Promise<void> {
    throw new Error('EventSub is not implemented in Phase 0 (planned for Phase 2).');
  }

  async stop(): Promise<void> {
    // Nothing to stop in Phase 0.
  }
}
