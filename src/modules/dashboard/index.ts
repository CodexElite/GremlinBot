/**
 * Dashboard module (Phase 1, Slice 3). The payload builder is pure:
 * DB state in, canonical payload + hash out. Slice 3 owns the lifecycle
 * (post / edit / recreate) and the dashboard-edit dispatcher; Slice 4
 * owns the admin commands.
 */
export {
  buildDashboardPayload,
  codePointLength,
  createDashboardNonce,
  formatUpcomingWeek,
  hashFetchedDashboard,
  parseAccentColor,
  parseLinkUrl,
  parseOptionalLinkUrl,
  truncateText,
  upcomingWindowUtcMs,
  utf16Length,
  type BuiltDashboardPayload,
  type DashboardLiveState,
  type DashboardRenderInput,
  type LinkDiagnostic,
} from './payload.js';
export { ExecutorStoppedError, LifecycleExecutor } from './executor.js';
export {
  isDashboardMessage,
  sortCandidatesNewestFirst,
  type DashboardMessageLike,
} from './identity.js';
export {
  DashboardDispatcher,
  type DashboardDispatcherDeps,
  type DashboardJobCounts,
} from './dispatcher.js';
export {
  DashboardLifecycle,
  type ChangeChannelResult,
  type DashboardAction,
  type DashboardActor,
  type DashboardLifecycleDeps,
  type DashboardScheduleRead,
  type EnsureResult,
} from './lifecycle.js';
