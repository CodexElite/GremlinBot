import type { TombstoneStore } from '../core/tombstones.js';
import { EventSubClient, type SimulatedEventSubProvider } from './eventsub.js';
import { HelixClient, type SimulatedHelixProvider } from './helix.js';
import { TwitchStreamState } from './stream-state.js';

type StateOptions = Omit<
  ConstructorParameters<typeof TwitchStreamState>[0],
  'helix' | 'privacyGeneration' | 'privacyBoundary' | 'scrubProviderText'
>;

interface SessionOptions extends StateOptions {
  tombstones: Pick<
    TombstoneStore,
    'privacyGeneration' | 'privacyBoundary' | 'scrubProviderText' | 'canPublish'
  >;
  broadcasterId: string;
  eventSubProvider: SimulatedEventSubProvider;
  helixProvider: SimulatedHelixProvider;
  access(reason: 'periodic' | 'reconnect', signal: AbortSignal): Promise<string | undefined>;
}

/** Fixture composition for the existing EventSub lifecycle and dashboard read path. */
export function createSimulatedStreamSession(options: SessionOptions) {
  const { broadcasterId, access, clock, tombstones } = options;
  const permitted = () => options.permitted() && tombstones.canPublish();
  const privacyGeneration = () => tombstones.privacyGeneration;
  const historyPermitted = (): boolean => permitted() && !state.historyDegraded;
  const helix = new HelixClient(
    broadcasterId,
    options.helixProvider,
    (signal) => access('periodic', signal),
    historyPermitted,
  );
  const state = new TwitchStreamState({
    ...options,
    helix,
    permitted,
    privacyGeneration,
    privacyBoundary: () => tombstones.privacyBoundary,
    scrubProviderText: (value) => tombstones.scrubProviderText(value),
  });
  let visibilityDirty = false;
  const flushVisibility = () => {
    if (!visibilityDirty || !permitted()) return;
    try {
      state.enqueueVisibilityEdit();
      visibilityDirty = false;
    } catch {
      // Preserve the signal for the next poll. A failed insert must not
      // prevent the transport from closing or supersede the prior edit.
    }
  };
  const eventSub = new EventSubClient({
    broadcasterId,
    access,
    permitted: historyPermitted,
    clock,
    privacyGeneration,
    provider: options.eventSubProvider,
    reconcile: (signal) => state.reconcile(signal),
    notification: (raw, signal) => state.ingest(raw, signal),
    onReadyChange() {
      visibilityDirty = true;
      flushVisibility();
    },
    onPoll: flushVisibility,
    onActivePoll: (signal) => state.poll(signal),
  });
  return {
    eventSub,
    /** Pass this callback to DashboardLifecycle. A disconnected session cannot report live. */
    readLive: () => (eventSub.connected ? state.readLive() : null),
  };
}
