/** Typed internal event bus. Modules talk through this bus and shared services;
 * they never import another module's internals (Spec §3, §4). */

export type BotEventMap = {
  'bot:started': { instanceId: string; startedAt: number };
  'bot:shutting-down': { reason: string };
  'lock:lost': { ownerInstanceId: string; ownershipEpoch: number; reason: string };
  'health:updated': { at: number; healthy: boolean };
  // Phase 1+ events are declared here as stubs so the bus shape is stable.
  // No Phase 1 publisher exists yet; emitting these in Phase 0 is an error.
  'stream:online': { twitchStreamId: string };
  'stream:offline': { twitchStreamId: string };
};

export type BotEventName = keyof BotEventMap;

type Handler<T> = (payload: T) => void | Promise<void>;

export class EventBus {
  private readonly handlers = new Map<BotEventName, Set<Handler<never>>>();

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

  async emit<T extends BotEventName>(event: T, payload: BotEventMap[T]): Promise<void> {
    const set = this.handlers.get(event);
    if (set === undefined) return;
    for (const handler of [...set]) {
      await handler(payload as never);
    }
  }

  listenerCount(event: BotEventName): number {
    return this.handlers.get(event)?.size ?? 0;
  }
}
