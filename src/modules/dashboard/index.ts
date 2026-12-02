/**
 * Dashboard module (Phase 1, Slice 2). The payload builder is pure:
 * DB state in, canonical payload + hash out. Slice 3 owns the lifecycle
 * (post / edit / recreate) and the dashboard-edit dispatcher; Slice 4
 * owns the admin commands.
 */
export {
  buildDashboardPayload,
  formatUpcomingWeek,
  parseAccentColor,
  parseLinkUrl,
  type BuiltDashboardPayload,
  type DashboardLiveState,
  type DashboardRenderInput,
} from './payload.js';
