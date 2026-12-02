/**
 * Dashboard module (Phase 1, Slice 2). The payload builder is pure:
 * DB state in, canonical payload + hash out. Slice 3 owns the lifecycle
 * (post / edit / recreate) and the dashboard-edit dispatcher; Slice 4
 * owns the admin commands.
 */
export {
  buildDashboardPayload,
  codePointLength,
  formatUpcomingWeek,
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
