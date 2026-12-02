/**
 * Twitch EventSub — placeholder, not implemented.
 * Phase 2 implements the WebSocket lifecycle (Spec §6, Addendum §A4):
 * user access token flow, session_welcome / keepalive / reconnect.
 * This stub exists so the module boundary is real and imports resolve, but it
 * makes no network calls and holds no subscriptions. EventSub state is
 * honestly reported as not-implemented by /status.
 */
/** The only EventSub state the bot can report until Phase 2 implements the WebSocket lifecycle. */
export const EVENTSUB_STATE = 'not_implemented' as const;

/**
 * Twitch EventSub WebSocket client (placeholder — not implemented).
 *
 * Phase 2 implements the session lifecycle described in the module header.
 * Until then there is no connection, no subscription, and no network call:
 * {@link EventSubClient.start} always throws and
 * {@link EventSubClient.connected} is always false.
 */
export class EventSubClient {
  /** Reports the EventSub state; always 'not_implemented' until Phase 2. */
  get state(): 'not_implemented' {
    return EVENTSUB_STATE;
  }

  /** Whether the EventSub WebSocket is connected; always false until Phase 2. */
  get connected(): boolean {
    return false;
  }

  /**
   * Connects to EventSub and subscribes to stream events.
   *
   * Not implemented: always throws. Phase 2 implements the WebSocket
   * lifecycle — do not call this expecting a live subscription before then.
   */
  async start(): Promise<void> {
    throw new Error('EventSub is not implemented in Phase 0 (planned for Phase 2).');
  }

  /**
   * Disconnects from EventSub and releases subscriptions.
   *
   * A no-op until Phase 2: there is no connection to stop, so there is
   * nothing to clean up.
   */
  async stop(): Promise<void> {}
}
