import { EventSubClient, type SimulatedEventSubProvider } from './eventsub.js';
import { HelixClient, type SimulatedHelixProvider } from './helix.js';
import { TwitchStreamState } from './stream-state.js';

type StateOptions = Omit<ConstructorParameters<typeof TwitchStreamState>[0], 'helix'>;

interface SessionOptions extends StateOptions {
  broadcasterId: string;
  eventSubProvider: SimulatedEventSubProvider;
  helixProvider: SimulatedHelixProvider;
  access(reason: 'periodic' | 'reconnect', signal: AbortSignal): Promise<string | undefined>;
}

/** Fixture composition for the existing EventSub lifecycle and dashboard read path. */
export function createSimulatedStreamSession(options: SessionOptions) {
  const { broadcasterId, access, permitted, clock } = options;
  const helix = new HelixClient(
    broadcasterId,
    options.helixProvider,
    (signal) => access('periodic', signal),
    permitted,
  );
  const state = new TwitchStreamState({ ...options, helix });
  const eventSub = new EventSubClient({
    broadcasterId,
    access,
    permitted,
    clock,
    provider: options.eventSubProvider,
    reconcile: (signal) => state.reconcile(signal),
    notification: (raw, signal) => state.ingest(raw, signal),
  });
  return {
    eventSub,
    /** Pass this callback to DashboardLifecycle. A disconnected session cannot report live. */
    readLive: () => (eventSub.connected ? state.readLive() : null),
  };
}
