/**
 * Schedule module — Phase 1, Slice 1 (schedule domain).
 * Template + instance services, timezone-aware wall-clock math, and
 * input validation. Dashboard rendering and admin commands arrive in
 * later slices; this module has no Discord dependency.
 */
export {
  ScheduleService,
  type MaterializationResult,
  type ScheduleActor,
} from './schedule-service.js';
export {
  nextOccurrence,
  partsInZone,
  resolveLocalTime,
  validateTimeZone,
  weekKeyForInstant,
  weekKeyForLocalDate,
  type LocalDateParts,
  type NextOccurrence,
  type ResolvedLocalTime,
} from './local-time.js';
