/** Typed internal event bus. Modules talk through this bus and shared services;
 * they never import another module's internals (Spec §3, §4). */

export type BotEventMap = {
  'bot:started': { instanceId: string; startedAt: number };
  'bot:shutting-down': { reason: string };
  'lock:lost': { ownerInstanceId: string; ownershipEpoch: number; reason: string };
  'health:updated': { at: number; healthy: boolean };
  // Stream events are declared here so the bus shape is stable, but no
  // publisher exists yet — Twitch EventSub (which publishes them)
  // arrives in Phase 2. Nothing emits these today.
  'stream:online': { twitchStreamId: string };
  'stream:offline': { twitchStreamId: string };
};

/** Names of the events the bus can carry. */
export type BotEventName = keyof BotEventMap;

type Handler<T> = (payload: T) => void | Promise<void>;

/** In-process publish/subscribe bus. Handlers run sequentially in registration order; a handler is awaited before the next runs. */
export class EventBus {
  private readonly handlers = new Map<BotEventName, Set<Handler<never>>>();

  /**
   * Subscribe to an event. Returns an unsubscribe function; call it when
   * the subscriber goes away so a dead handler is never invoked.
   */
  on<T extends BotEventName>(event: T, handler: Handler<BotEventMap[T]>): () => void {
    let set = this.handlers.get(event);
    if (set === undefined) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler as Handler<never>);
    return () => {
      set.delete(handler as Handler<never>);
    };
  }

  /**
   * Emit an event to all subscribers, in registration order. A handler
   * that throws rejects the emit — subscribers must not throw for
   * routine failures. Emitting an event with no subscribers is a no-op.
   */
  async emit<T extends BotEventName>(event: T, payload: BotEventMap[T]): Promise<void> {
    const set = this.handlers.get(event);
    if (set === undefined) return;
    for (const handler of [...set]) {
      await handler(payload as never);
    }
  }

  /** How many handlers are subscribed to an event (0 when none). */
  listenerCount(event: BotEventName): number {
    return this.handlers.get(event)?.size ?? 0;
  }
}
