import type Database from 'better-sqlite3';
import type { Clock } from '../../core/clock.js';
import type { Logger } from '../../core/logger.js';
import type { SettingsService } from '../../config/settings-service.js';
import type { AuditRepository } from '../../db/repositories/audit-repository.js';

/**
 * Retention pruning (Phase 1, Slice 5; Spec §7, plan P1-14).
 *
 * Three windows, one job: the audit log at the owner-configurable
 * `audit_retention_days` (default 90, clamped 30–365 — an invalid
 * stored value falls back to 90 with a warning, never to a
 * fail-open zero), `processed_events` at 30 days, stream records
 * at 12 months. No stream rows exist in Phase 1, but the prune is
 * written now so Phase 2/3 only add rows, not a new job — the
 * streams delete cascades to category history and viewer samples
 * through the schema's `ON DELETE CASCADE`, so no child cleanup is
 * needed. The job runs daily as a non-critical scheduler job: a
 * missed day only delays pruning, it never blocks publishing.
 *
 * Pruning is deliberately separate from the purge service: a purge
 * is an on-demand, owner-invoked deletion of one identifier; this
 * is time-based, whole-table hygiene that runs whether or not
 * anyone asked. The audit prune is the second sanctioned exception
 * to the audit log's append-only norm (the first is the purge
 * anonymization — see the audit repository header).
 */

export const DEFAULT_AUDIT_RETENTION_DAYS = 90;
export const MIN_AUDIT_RETENTION_DAYS = 30;
export const MAX_AUDIT_RETENTION_DAYS = 365;
export const PROCESSED_EVENTS_RETENTION_DAYS = 30;
export const STREAM_RETENTION_MONTHS = 12;

/** What one pruning run removed, per table, plus the audit window it used. */
export interface RetentionReport {
  auditPruned: number;
  processedEventsPruned: number;
  streamsPruned: number;
  auditRetentionDays: number;
  auditRetentionInvalid: boolean;
}

/**
 * Resolve the audit retention window from the setting. An unset
 * value means the 90-day default; a non-numeric or out-of-range
 * value means the default too, flagged invalid so the job can warn
 * — a bad stored value must never silently widen or narrow the
 * window (in particular it must never resolve to 0 and wipe the
 * log, or to infinity and keep it forever).
 */
export function resolveAuditRetentionDays(settings: SettingsService): {
  days: number;
  invalid: boolean;
} {
  const raw = settings.get('audit_retention_days');
  if (raw === undefined) return { days: DEFAULT_AUDIT_RETENTION_DAYS, invalid: false };
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) return { days: DEFAULT_AUDIT_RETENTION_DAYS, invalid: true };
  if (parsed < MIN_AUDIT_RETENTION_DAYS || parsed > MAX_AUDIT_RETENTION_DAYS) {
    return { days: DEFAULT_AUDIT_RETENTION_DAYS, invalid: true };
  }
  return { days: parsed, invalid: false };
}

export interface RetentionDeps {
  db: Database.Database;
  audit: AuditRepository;
  settings: SettingsService;
  logger: Logger;
  clock: Clock;
}

/**
 * Prune expired rows. Each table is its own delete (no cross-table
 * transaction — the tables are independent, and a failure on one
 * must not roll back the others; the job reports per-table counts
 * and logs the failure). Returns the counts.
 */
export function pruneRetention(deps: RetentionDeps): RetentionReport {
  const now = deps.clock.now();
  const { days, invalid } = resolveAuditRetentionDays(deps.settings);
  if (invalid) {
    deps.logger.warn(
      { setting: 'audit_retention_days' },
      'audit retention setting is invalid; using the 90-day default',
    );
  }
  const dayMs = 24 * 60 * 60 * 1000;
  const auditCutoff = now - days * dayMs;
  const processedCutoff = now - PROCESSED_EVENTS_RETENTION_DAYS * dayMs;
  // 12 calendar months back, not 365 days: a stream from Feb 29
  // ages out on Feb 28 the next year, not Mar 1.
  const streamDate = new Date(now);
  streamDate.setUTCMonth(streamDate.getUTCMonth() - STREAM_RETENTION_MONTHS);
  const streamCutoff = streamDate.getTime();

  const auditPruned = deps.audit.pruneOlderThan(auditCutoff);
  const processedEventsPruned = deps.db
    .prepare('DELETE FROM processed_events WHERE received_at < ?')
    .run(processedCutoff).changes;
  const streamsPruned = deps.db
    .prepare('DELETE FROM streams WHERE COALESCE(ended_at, started_at) < ?')
    .run(streamCutoff).changes;
  if (auditPruned > 0 || processedEventsPruned > 0 || streamsPruned > 0) {
    deps.logger.info(
      { auditPruned, processedEventsPruned, streamsPruned, auditRetentionDays: days },
      'retention pruning removed expired rows',
    );
  }
  return {
    auditPruned,
    processedEventsPruned,
    streamsPruned,
    auditRetentionDays: days,
    auditRetentionInvalid: invalid,
  };
}
