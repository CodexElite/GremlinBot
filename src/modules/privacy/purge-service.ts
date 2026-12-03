import type Database from 'better-sqlite3';
import { ANONYMIZED_ACTOR } from '../../core/constants.js';
import type { Clock } from '../../core/clock.js';
import { AppError, ValidationError } from '../../core/errors.js';
import type { Logger } from '../../core/logger.js';
import { listBackups } from '../../core/backup.js';
import {
  type TombstoneEntry,
  type TombstoneKind,
  TombstoneKeyError,
  type TombstoneStore,
} from '../../core/tombstones.js';
import type { AuditRepository } from '../../db/repositories/audit-repository.js';
import type { SettingsRepository } from '../../db/repositories/settings-repository.js';
import type { ScheduleInstancesRepository } from '../../db/repositories/schedule-instances-repository.js';
import type { OutboxRepository } from '../../db/repositories/outbox-repository.js';
import type { DashboardStateRepository } from '../../db/repositories/dashboard-state-repository.js';
import { hasExactIdentifierLeaf, scrubIdentifier } from '../../db/json-scrub.js';

/**
 * Purge service (Phase 1, Slice 5; Spec §7, Addendum A6/R2-006,
 * plan P1-11/P1-12/P1-24/P1-25/P1-26/P1-27/P1-33/P1-34, D-P1-03,
 * D-P1-04, F-2/F-3/F-5).
 *
 * Deletion is a two-phase, resumable procedure, not a single query:
 *
 *   1. The tombstone entry is durably written (and verified by
 *      re-read) BEFORE any row is touched. The entry IS the purge
 *      state (P1-33) — a crash at any later point leaves an
 *      unfinished entry that the startup resume, or a re-run of the
 *      command, picks up idempotently.
 *   2. Each step runs in its own database transaction (all-or-
 *      nothing per step), records its counts on the entry, and is
 *      idempotent — re-running a step that already ran changes
 *      nothing (the identifier is already gone from that table).
 *   3. The verification search runs last and must return zero
 *      before the entry is marked completed. A purge never reports
 *      completion it did not achieve: a failed verification leaves
 *      the entry unfinished with the remaining counts, and the
 *      reply says exactly what was and was not removed.
 *   4. The completion audit entry (tombstone hash only, never the
 *      raw identifier) is written after verification passes and
 *      before the entry is marked completed.
 *
 * Attribution vs deletion (D-P1-03, F-2): rows that ARE the
 * person's data (person-only outbox jobs, rows naming the
 * identifier as subject) are deleted outright; shared operational
 * rows (audit entries, settings, schedule instances) survive with
 * the identifier replaced by the `deleted-user` marker, so the
 * record keeps its shape but no longer names anyone.
 *
 * Dispatch coordination (P1-24, F-5): command purges run through
 * the dispatcher's executor (`runExclusive`), so no dashboard
 * dispatch is in flight while rows are being scrubbed. While an
 * entry is unfinished, the tombstone store's publish gate refuses
 * every dispatch — the identifier is treated as deleted for
 * dispatch from the moment the entry is written. Dispatch always
 * regenerates its payload from current DB state, so a job
 * dispatched after a purge can only publish scrubbed data; the
 * gate exists to cover the window where a purge is mid-flight.
 *
 * Restore (P1-25): a restore can bring back an identifier the bot
 * has already forgotten. Re-application works by enumeration: the
 * bot hashes every candidate identifier recoverable from the
 * restored database (column values + every 16–20-digit substring
 * of every digit run in the text fields) and re-runs the purge
 * for any candidate matching a tombstone. The enumeration covers
 * exactly the fields the verification search covers, so "no
 * candidate matches" is equivalent to "nothing left to purge" —
 * the purge is only ever marked complete after a zero
 * verification, and a zero verification with a known identifier
 * implies no candidate can exist.
 *
 * The raw identifier never appears in a tombstone entry, an audit
 * entry, a log line, or a reply — only the tombstone hash and
 * per-table counts. The confirmation code is the first 8 hex of
 * the hash: a typo guard bound to the target, not a secret — the
 * owner tier is the authentication.
 */

/** A Discord snowflake: 16–20 decimal digits. */
export const IDENTIFIER_PATTERN = /^\d{16,20}$/;
/** Backups age out this many days after the newest backup that could contain the identifier (Spec §7). */
export const AGE_OUT_DAYS = 7;
/** A backup is "still running" when the newest backup is at most this old; older means rotation may be stalled (P1-26). */
export const BACKUP_STALL_MS = 48 * 60 * 60 * 1000;

/** Per-table counts for a person purge. */
export interface PersonPurgeCounts {
  auditAnonymized: number;
  auditScrubbed: number;
  settingsAnonymized: number;
  settingsScrubbed: number;
  instancesAnonymized: number;
  instancesScrubbed: number;
  outboxCancelled: number;
  outboxScrubbed: number;
}

const EMPTY_PERSON_COUNTS: PersonPurgeCounts = {
  auditAnonymized: 0,
  auditScrubbed: 0,
  settingsAnonymized: 0,
  settingsScrubbed: 0,
  instancesAnonymized: 0,
  instancesScrubbed: 0,
  outboxCancelled: 0,
  outboxScrubbed: 0,
};

/** Backup age-out computation (P1-26). */
export interface AgeOutInfo {
  /** When the newest backup that could contain the identifier ages out, or null when no local backups exist. */
  ageOutAt: number | null;
  /** False when the age-out date is not yet assured (newest backup > 48 h old — rotation may be stalled). */
  assured: boolean;
  /** Newest local backup's mtime, or null when there are none. */
  newestBackupAt: number | null;
  /** How many local backup files exist. */
  backupCount: number;
}

/**
 * Age-out from the backup files on disk: the newest backup that
 * could contain the identifier ages out `AGE_OUT_DAYS` after it
 * was taken, under normal rotation. Assured only when backups are
 * demonstrably still running (newest < 48 h old); a stale newest
 * backup means rotation may have stalled, and the reply must say
 * so plainly instead of promising a date. No local backups means
 * nothing local to age out.
 */
export function computeAgeOut(backupDir: string, now: number): AgeOutInfo {
  const backups = listBackups(backupDir);
  if (backups.length === 0) {
    return { ageOutAt: null, assured: true, newestBackupAt: null, backupCount: 0 };
  }
  const newest = backups[0];
  if (newest === undefined) {
    return { ageOutAt: null, assured: true, newestBackupAt: null, backupCount: 0 };
  }
  return {
    ageOutAt: newest.mtime + AGE_OUT_DAYS * 24 * 60 * 60 * 1000,
    assured: now - newest.mtime <= BACKUP_STALL_MS,
    newestBackupAt: newest.mtime,
    backupCount: backups.length,
  };
}

/**
 * Every 16–20-digit substring of a digit run. Identifiers are
 * validated as 16–20 digits, but a text field can hold one as a
 * substring of a longer digit run (a pasted number, a concatenated
 * ID) — the verification search is substring-based (LIKE), so the
 * enumeration must be substring-based too, or a row the purge
 * missed would be unrecoverable on restore.
 */
function digitSubstrings(run: string): string[] {
  const out: string[] = [];
  for (let len = 16; len <= 20; len += 1) {
    for (let start = 0; start + len <= run.length; start += 1) {
      out.push(run.slice(start, start + len));
    }
  }
  return out;
}

/**
 * Candidate identifiers recoverable from the database: every value
 * in the identifier-bearing columns, plus every 16–20-digit
 * substring of every digit run in the JSON/text fields. This is
 * the set the restore re-application hashes against the tombstones.
 * It covers exactly the fields the verification search covers
 * (`audit_log.actor_id` + detail, `settings.updated_by` + value,
 * `schedule_instances.created_by` + note, outbox payloads).
 */
export function enumeratePersonCandidates(db: Database.Database): string[] {
  const candidates = new Set<string>();
  const columns = db
    .prepare(
      `SELECT actor_id AS id FROM audit_log
       UNION SELECT updated_by FROM settings
       UNION SELECT created_by FROM schedule_instances`,
    )
    .all() as { id: string | null }[];
  for (const row of columns) {
    if (row.id !== null && IDENTIFIER_PATTERN.test(row.id)) candidates.add(row.id);
  }
  const texts = db
    .prepare(
      `SELECT detail AS text FROM audit_log
       UNION ALL SELECT value FROM settings
       UNION ALL SELECT note FROM schedule_instances WHERE note IS NOT NULL
       UNION ALL SELECT payload FROM outbox_jobs`,
    )
    .all() as { text: string | null }[];
  for (const row of texts) {
    if (row.text === null) continue;
    for (const run of row.text.match(/\d+/g) ?? []) {
      for (const candidate of digitSubstrings(run)) candidates.add(candidate);
    }
  }
  return [...candidates];
}

/** What a purge preview carries: the hash, the confirmation code,
 * the per-table counts, and the backup age-out. */
export interface PurgePreview {
  hash: string;
  confirmCode: string;
  counts: Record<string, number>;
  total: number;
  ageOut: AgeOutInfo;
  alreadyCompleted: boolean;
  resumable: boolean;
}

/** What a purge execution returns. `completed` is false when the
 * purge failed partway — `remaining` then says what is left, and
 * `error` says why. Never report completion that did not happen. */
export interface PurgeResult {
  hash: string;
  completed: boolean;
  alreadyCompleted: boolean;
  counts: Record<string, number>;
  remaining: Record<string, number>;
  ageOut: AgeOutInfo;
  error?: string;
  /** Guild purge only: the live dashboard message could not be
   * deleted from Discord and needs manual deletion. */
  dashboardMessageManualDelete?: { channelId: string; messageId: string };
}

/** One resume/re-application outcome, per tombstone entry. */
export interface ResumeOutcome {
  resumed: number;
  completed: number;
  failed: { hash: string; error: string }[];
}

export interface PurgeServiceDeps {
  db: Database.Database;
  audit: AuditRepository;
  settings: SettingsRepository;
  instances: ScheduleInstancesRepository;
  outbox: OutboxRepository;
  dashboardState: DashboardStateRepository;
  tombstones: TombstoneStore;
  logger: Logger;
  clock: Clock;
  /** Directory holding the backup files (BACKUP_DIR). */
  backupDir: string;
  guildId: string;
  /**
   * Serialize with dashboard dispatch (the dispatcher's executor).
   * The purge runs inside it; the resume path must NOT use it —
   * the dispatcher calls the resume from inside its own executor
   * turn, and re-entering would deadlock.
   */
  runExclusive: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Guild-purge gate (P1-12): read through the settings service, the single read path. */
  isGuildPurgeEnabled: () => boolean;
  /**
   * Delete the live dashboard message on guild purge. Returns true
   * when deleted or already gone. Absent when the lifecycle is not
   * wired (tests): the reply then lists manual deletion.
   */
  deleteDashboardMessage?: (channelId: string, messageId: string) => Promise<boolean>;
}

/** Tables deleted outright by a guild purge, with their row counts. */
const GUILD_TABLES = [
  'settings',
  'schedule_slots',
  'schedule_instances',
  'streams',
  'publications',
  'dashboard_state',
  'outbox_jobs',
  'processed_events',
  'audit_log',
  'twitch_tokens',
] as const;

/**
 * The purge service. All public entry points are async (command
 * purges serialize through the dispatcher executor); the internal
 * steps are synchronous better-sqlite3 transactions, and the resume
 * / re-application paths are synchronous except for the guild
 * purge's single Discord delete.
 */
export class PurgeService {
  constructor(private readonly deps: PurgeServiceDeps) {}

  // -- validation -------------------------------------------------

  private validateIdentifier(identifier: unknown): string {
    if (typeof identifier !== 'string' || !IDENTIFIER_PATTERN.test(identifier)) {
      throw new ValidationError('A user ID must be 16–20 digits.');
    }
    return identifier;
  }

  // -- person purge -----------------------------------------------

  /** Verification search (R2-006): rows naming the identifier anywhere, per table. Zero everywhere is the only pass. */
  verifyPerson(identifier: string): PersonPurgeCounts {
    return {
      auditAnonymized: this.deps.audit.countNaming(identifier),
      auditScrubbed: 0,
      settingsAnonymized: this.deps.settings.countNaming(identifier),
      settingsScrubbed: 0,
      instancesAnonymized: this.deps.instances.countNaming(identifier),
      instancesScrubbed: 0,
      outboxCancelled: 0,
      outboxScrubbed: this.deps.outbox.countNaming(identifier),
    };
  }

  private personTotal(counts: PersonPurgeCounts): number {
    return (
      counts.auditAnonymized +
      counts.settingsAnonymized +
      counts.instancesAnonymized +
      counts.outboxScrubbed
    );
  }

  /**
   * Preview a person purge: the hash, the confirmation code, and
   * the counts — before anything is written. A completed entry
   * previews as already-completed (re-running the command confirms
   * instead of re-purging); an unfinished entry previews as
   * resumable. Throws `TombstoneKeyError` when no usable key is
   * configured — the command fails closed before any preview is
   * shown.
   */
  previewPerson(identifier: string): PurgePreview {
    const id = this.validateIdentifier(identifier);
    const { hash } = this.deps.tombstones.computeHash('person', id);
    const entry = this.deps.tombstones.getEntry(hash);
    const counts = this.verifyPerson(id);
    return {
      hash,
      confirmCode: hash.slice(0, 8),
      counts: { ...counts },
      total: this.personTotal(counts),
      ageOut: computeAgeOut(this.deps.backupDir, this.deps.clock.now()),
      alreadyCompleted: entry?.status === 'completed' && this.personTotal(counts) === 0,
      resumable: entry !== undefined && entry.status !== 'completed',
    };
  }

  /**
   * Execute a person purge (owner-only, confirmed). The
   * confirmation code must equal the first 8 hex of the tombstone
   * hash — a typo guard bound to the target. Runs through the
   * dispatcher's executor so no dispatch is in flight.
   */
  async executePerson(
    identifier: string,
    confirmCode: string,
    actorId: string,
  ): Promise<PurgeResult> {
    const id = this.validateIdentifier(identifier);
    const { hash } = this.deps.tombstones.computeHash('person', id);
    if (confirmCode !== hash.slice(0, 8)) {
      throw new ValidationError(
        'Confirmation does not match this deletion. Re-run the preview and copy the code it shows.',
      );
    }
    return this.deps.runExclusive(() => Promise.resolve(this.executePersonInternal(id, actorId)));
  }

  /**
   * The purge itself (synchronous). Called inside the executor by
   * `executePerson`, and directly by the resume / re-application
   * paths (which already hold the executor or run at startup).
   * Idempotent: a completed entry with a zero verification returns
   * already-completed; a completed entry with a non-zero
   * verification (data came back via restore) re-opens and re-runs.
   */
  executePersonInternal(identifier: string, actorId: string): PurgeResult {
    const now = this.deps.clock.now();
    const { hash, keyVersion } = this.deps.tombstones.computeHash('person', identifier);
    const ageOut = computeAgeOut(this.deps.backupDir, now);
    let entry = this.deps.tombstones.getEntry(hash);
    const preCounts = this.verifyPerson(identifier);
    if (entry?.status === 'completed' && this.personTotal(preCounts) === 0) {
      return {
        hash,
        completed: true,
        alreadyCompleted: true,
        counts: { ...EMPTY_PERSON_COUNTS },
        remaining: { ...EMPTY_PERSON_COUNTS },
        ageOut,
      };
    }
    if (entry === undefined) {
      this.deps.tombstones.writeEntry({
        hash,
        kind: 'person',
        keyVersion,
        status: 'in-progress',
        steps: [],
        counts: {},
        createdAt: now,
        updatedAt: now,
      });
      entry = this.deps.tombstones.getEntry(hash);
    } else if (entry.status === 'completed') {
      // Data came back (restore): re-open the entry and re-run.
      this.deps.tombstones.updateEntry(hash, { status: 'in-progress', updatedAt: now });
    }
    if (entry === undefined) {
      throw new AppError('PURGE_FAILED', 'The tombstone entry could not be written.');
    }

    const counts: PersonPurgeCounts = { ...EMPTY_PERSON_COUNTS };
    const recordStep = (name: string, stepCounts: Record<string, number>): void => {
      for (const [key, value] of Object.entries(stepCounts)) {
        counts[key as keyof PersonPurgeCounts] =
          (counts[key as keyof PersonPurgeCounts] ?? 0) + value;
      }
      this.deps.tombstones.updateEntry(hash, {
        steps: [{ name, at: this.deps.clock.now(), counts: { ...stepCounts } }],
        counts: { ...counts },
        updatedAt: this.deps.clock.now(),
      });
    };

    try {
      // Step 1 — audit: anonymize attribution, scrub detail JSON.
      const auditCounts = this.deps.db.transaction(() => {
        const anonymized = this.deps.audit.anonymizeActor(identifier);
        const scrubbed = this.deps.audit.scrubDetail(identifier);
        return { auditAnonymized: anonymized, auditScrubbed: scrubbed };
      })();
      recordStep('audit', auditCounts);

      // Step 2 — settings: anonymize updated_by, scrub values.
      const settingsCounts = this.deps.db.transaction(() => {
        const anonymized = this.deps.settings.anonymizeUpdatedBy(identifier);
        const scrubbed = this.deps.settings.scrubValues(identifier, this.deps.clock.now());
        return { settingsAnonymized: anonymized, settingsScrubbed: scrubbed };
      })();
      recordStep('settings', settingsCounts);

      // Step 3 — instances: anonymize created_by, scrub notes.
      const instanceCounts = this.deps.db.transaction(() => {
        const anonymized = this.deps.instances.anonymizeCreatedBy(identifier);
        const scrubbed = this.deps.instances.scrubNotes(identifier, this.deps.clock.now());
        return { instancesAnonymized: anonymized, instancesScrubbed: scrubbed };
      })();
      recordStep('instances', instanceCounts);

      // Step 4 — outbox: person-only jobs cancelled, shared jobs scrubbed.
      const outboxCounts = this.deps.db.transaction(() => {
        let cancelled = 0;
        let scrubbed = 0;
        for (const job of this.deps.outbox.listNaming(identifier)) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(job.payload);
          } catch {
            parsed = undefined;
          }
          const scrubbedPayload =
            parsed === undefined
              ? job.payload.split(identifier).join(ANONYMIZED_ACTOR)
              : JSON.stringify(scrubIdentifier(parsed, identifier, ANONYMIZED_ACTOR));
          const personOnly =
            parsed !== undefined &&
            job.kind !== 'dashboard-edit' &&
            hasExactIdentifierLeaf(parsed, identifier);
          if (personOnly) {
            if (this.deps.outbox.cancelJob(job.id, scrubbedPayload, this.deps.clock.now())) {
              cancelled += 1;
            }
          } else if (
            this.deps.outbox.scrubPayload(job.id, scrubbedPayload, this.deps.clock.now())
          ) {
            scrubbed += 1;
          }
        }
        return { outboxCancelled: cancelled, outboxScrubbed: scrubbed };
      })();
      recordStep('outbox', outboxCounts);
    } catch (error) {
      const reason = error instanceof AppError ? error.code : 'PURGE_FAILED';
      this.deps.tombstones.updateEntry(hash, {
        status: 'failed',
        error: reason,
        counts: { ...counts },
        updatedAt: this.deps.clock.now(),
      });
      this.deps.logger.error(
        { tombstoneHash: hash, error: reason },
        'person purge failed partway; entry left resumable',
      );
      const remaining = this.verifyPerson(identifier);
      return {
        hash,
        completed: false,
        alreadyCompleted: false,
        counts: { ...counts },
        remaining: { ...remaining },
        ageOut,
        error: reason,
      };
    }

    // Step 5 — verification: zero everywhere, or not complete.
    const remaining = this.verifyPerson(identifier);
    if (this.personTotal(remaining) !== 0) {
      this.deps.tombstones.updateEntry(hash, {
        status: 'failed',
        error: 'verification-nonzero',
        counts: { ...counts },
        updatedAt: this.deps.clock.now(),
      });
      this.deps.logger.error(
        { tombstoneHash: hash, remaining },
        'person purge verification returned non-zero; entry left resumable',
      );
      return {
        hash,
        completed: false,
        alreadyCompleted: false,
        counts: { ...counts },
        remaining: { ...remaining },
        ageOut,
        error: 'verification-nonzero',
      };
    }

    this.completeEntry(hash, 'person', actorId, { ...counts }, ageOut, now);
    // Re-render the live dashboard from scrubbed state: the old
    // message still shows the pre-purge render until an edit lands.
    // Best effort — a missed enqueue is covered by the 5-min tick
    // re-checking, and the purge itself is already complete.
    try {
      this.deps.db.transaction(() => {
        this.deps.outbox.enqueueDashboardEdit(this.deps.guildId, 'privacy-purge');
      })();
    } catch (error) {
      this.deps.logger.warn(
        { tombstoneHash: hash, error: error instanceof Error ? error.message : 'unknown' },
        'person purge completed but the dashboard refresh job could not be enqueued',
      );
    }
    return {
      hash,
      completed: true,
      alreadyCompleted: false,
      counts: { ...counts },
      remaining: { ...EMPTY_PERSON_COUNTS },
      ageOut,
    };
  }

  /**
   * Mark an entry completed: the completion audit entry first
   * (hash only — deduped by hash, so a resumed purge does not
   * write it twice), then the entry itself. The audit entry is
   * written before the mark so a crash between the two still
   * leaves the completion recorded; the entry is the gate, and a
   * resume re-checks the audit before writing again.
   */
  private completeEntry(
    hash: string,
    kind: TombstoneKind,
    actorId: string,
    counts: Record<string, number>,
    ageOut: AgeOutInfo,
    now: number,
  ): void {
    if (this.deps.audit.countNaming(hash) === 0) {
      this.deps.audit.record({
        actorId,
        action: kind === 'person' ? 'privacy.purge.completed' : 'privacy.guild-purge.completed',
        detail: {
          tombstoneHash: hash,
          counts,
          ageOutAt: ageOut.ageOutAt === null ? null : new Date(ageOut.ageOutAt).toISOString(),
          ageOutAssured: ageOut.assured,
          at: new Date(now).toISOString(),
        },
      });
    }
    const patch: Partial<TombstoneEntry> = {
      status: 'completed',
      completedAt: now,
      ageOutAssured: ageOut.assured,
      counts: { ...counts },
      updatedAt: now,
    };
    if (ageOut.ageOutAt !== null) patch.ageOutAt = ageOut.ageOutAt;
    this.deps.tombstones.updateEntry(hash, patch);
    this.deps.logger.info({ tombstoneHash: hash, kind, counts }, 'purge completed and verified');
  }

  // -- guild purge --------------------------------------------------

  /** Row counts for every guild table (guild-purge preview + verification). */
  countGuildRows(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const table of GUILD_TABLES) {
      const row = this.deps.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
        n: number;
      };
      counts[table] = row.n;
    }
    return counts;
  }

  private guildTotal(counts: Record<string, number>): number {
    return Object.values(counts).reduce((sum, n) => sum + n, 0);
  }

  /**
   * Preview a guild purge. Returns `enabled: false` when the
   * `guild_purge_enabled` setting is not true — the command then
   * refuses without showing counts. A completed entry previews as
   * already-completed; an unfinished entry as resumable.
   */
  previewGuild(): PurgePreview & { enabled: boolean } {
    const enabled = this.deps.isGuildPurgeEnabled();
    const { hash } = this.deps.tombstones.computeHash('guild', this.deps.guildId);
    const entry = this.deps.tombstones.getEntry(hash);
    const counts = this.countGuildRows();
    const ageOut = computeAgeOut(this.deps.backupDir, this.deps.clock.now());
    return {
      enabled,
      hash,
      confirmCode: hash.slice(0, 8),
      counts,
      total: this.guildTotal(counts),
      ageOut,
      alreadyCompleted: entry?.status === 'completed' && this.guildTotal(counts) === 0,
      resumable: entry !== undefined && entry.status !== 'completed',
    };
  }

  /**
   * Execute a guild purge (owner-only, confirmed, gated by
   * `guild_purge_enabled`). Deletes every guild row — settings,
   * slots, instances, streams (+ cascade children), publications,
   * dashboard state, outbox jobs, processed events, audit log, and
   * Twitch tokens. `instance_lock` is NOT deleted: it is the
   * publisher lock, not guild data. After a guild purge the bot
   * holds no configuration at all and must be reconfigured; the
   * reply says so. The live Discord dashboard message is deleted
   * best-effort first (it contains no identifiers by design, but a
   * stale render is still the guild's data); when that fails or is
   * unwired, the reply lists it for manual deletion.
   */
  async executeGuild(confirmCode: string, actorId: string): Promise<PurgeResult> {
    if (!this.deps.isGuildPurgeEnabled()) {
      throw new ValidationError(
        'Guild purge is disabled. An owner must set guild_purge_enabled to true first.',
      );
    }
    const { hash } = this.deps.tombstones.computeHash('guild', this.deps.guildId);
    if (confirmCode !== hash.slice(0, 8)) {
      throw new ValidationError(
        'Confirmation does not match this deletion. Re-run the preview and copy the code it shows.',
      );
    }
    return this.deps.runExclusive(() => this.executeGuildInternal(actorId));
  }

  private async executeGuildInternal(actorId: string): Promise<PurgeResult> {
    const now = this.deps.clock.now();
    const { hash, keyVersion } = this.deps.tombstones.computeHash('guild', this.deps.guildId);
    const ageOut = computeAgeOut(this.deps.backupDir, now);
    const preCounts = this.countGuildRows();
    let entry = this.deps.tombstones.getEntry(hash);
    if (entry?.status === 'completed' && this.guildTotal(preCounts) === 0) {
      return {
        hash,
        completed: true,
        alreadyCompleted: true,
        counts: {},
        remaining: {},
        ageOut,
      };
    }
    if (entry === undefined) {
      this.deps.tombstones.writeEntry({
        hash,
        kind: 'guild',
        keyVersion,
        status: 'in-progress',
        steps: [],
        counts: {},
        createdAt: now,
        updatedAt: now,
      });
    } else if (entry.status === 'completed') {
      this.deps.tombstones.updateEntry(hash, { status: 'in-progress', updatedAt: now });
    }
    entry = this.deps.tombstones.getEntry(hash);
    if (entry === undefined) {
      throw new AppError('PURGE_FAILED', 'The tombstone entry could not be written.');
    }

    const counts: Record<string, number> = {};
    const recordStep = (name: string, stepCounts: Record<string, number>): void => {
      for (const [key, value] of Object.entries(stepCounts)) {
        counts[key] = (counts[key] ?? 0) + value;
      }
      this.deps.tombstones.updateEntry(hash, {
        steps: [{ name, at: this.deps.clock.now(), counts: { ...stepCounts } }],
        counts: { ...counts },
        updatedAt: this.deps.clock.now(),
      });
    };

    // Step 0 — live dashboard message, best effort, BEFORE the
    // state row is deleted (the row holds the channel/message IDs).
    // The location is recorded on the entry so a resume can retry
    // the delete even after the row is gone.
    let manualDelete: { channelId: string; messageId: string } | undefined;
    const state = this.deps.dashboardState.get(this.deps.guildId);
    if (state !== undefined && state.channel_id !== null && state.message_id !== null) {
      const channelId = state.channel_id;
      const messageId = state.message_id;
      let deleted = false;
      if (this.deps.deleteDashboardMessage !== undefined) {
        try {
          deleted = await this.deps.deleteDashboardMessage(channelId, messageId);
        } catch {
          deleted = false;
        }
      }
      if (!deleted) manualDelete = { channelId, messageId };
      recordStep('dashboard-message', {
        deleted: deleted ? 1 : 0,
        manualDelete: deleted ? 0 : 1,
      });
    }

    try {
      const steps: Array<{ name: string; table: string }> = [
        { name: 'dashboard-state', table: 'dashboard_state' },
        { name: 'outbox', table: 'outbox_jobs' },
        { name: 'settings', table: 'settings' },
        { name: 'slots', table: 'schedule_slots' },
        { name: 'instances', table: 'schedule_instances' },
        { name: 'streams', table: 'streams' },
        { name: 'publications', table: 'publications' },
        { name: 'processed-events', table: 'processed_events' },
        { name: 'audit', table: 'audit_log' },
        { name: 'twitch-tokens', table: 'twitch_tokens' },
      ];
      for (const step of steps) {
        const deleted = this.deps.db.transaction(() => {
          return this.deps.db.prepare(`DELETE FROM ${step.table}`).run().changes;
        })();
        recordStep(step.name, { [step.table]: deleted });
      }
    } catch (error) {
      const reason = error instanceof AppError ? error.code : 'PURGE_FAILED';
      this.deps.tombstones.updateEntry(hash, {
        status: 'failed',
        error: reason,
        counts: { ...counts },
        updatedAt: this.deps.clock.now(),
      });
      this.deps.logger.error(
        { tombstoneHash: hash, error: reason },
        'guild purge failed partway; entry left resumable',
      );
      const remaining = this.countGuildRows();
      return {
        hash,
        completed: false,
        alreadyCompleted: false,
        counts: { ...counts },
        remaining,
        ageOut,
        error: reason,
        ...(manualDelete === undefined ? {} : { dashboardMessageManualDelete: manualDelete }),
      };
    }

    const remaining = this.countGuildRows();
    if (this.guildTotal(remaining) !== 0) {
      this.deps.tombstones.updateEntry(hash, {
        status: 'failed',
        error: 'verification-nonzero',
        counts: { ...counts },
        updatedAt: this.deps.clock.now(),
      });
      this.deps.logger.error(
        { tombstoneHash: hash, remaining },
        'guild purge verification returned non-zero; entry left resumable',
      );
      return {
        hash,
        completed: false,
        alreadyCompleted: false,
        counts: { ...counts },
        remaining,
        ageOut,
        error: 'verification-nonzero',
        ...(manualDelete === undefined ? {} : { dashboardMessageManualDelete: manualDelete }),
      };
    }

    this.completeEntry(hash, 'guild', actorId, { ...counts }, ageOut, now);
    const result: PurgeResult = {
      hash,
      completed: true,
      alreadyCompleted: false,
      counts: { ...counts },
      remaining: {},
      ageOut,
    };
    if (manualDelete !== undefined) result.dashboardMessageManualDelete = manualDelete;
    return result;
  }

  // -- resume + restore re-application ------------------------------

  /**
   * Resume every unfinished purge (P1-33/34). Person entries are
   * resumed by enumerating candidates from the current database
   * and re-running the purge for the one matching the hash; when
   * no candidate matches, the enumeration proves nothing is left
   * to purge (it covers exactly the verification fields), so the
   * entry is completed with a `resume-no-candidate` step. Guild
   * entries re-run against the configured guild ID. Failures are
   * collected per entry — one stuck purge never blocks the others
   * — and the caller decides what a failure means (startup resume
   * logs and continues degraded; restore re-application is fatal).
   * Must NOT run through `runExclusive`: the dispatcher calls this
   * from inside its own executor turn.
   */
  async resumeUnfinished(): Promise<ResumeOutcome> {
    const outcome: ResumeOutcome = { resumed: 0, completed: 0, failed: [] };
    for (const entry of this.deps.tombstones.listUnfinished()) {
      try {
        if (entry.kind === 'guild') {
          const { hash } = this.deps.tombstones.computeHash('guild', this.deps.guildId);
          if (hash !== entry.hash) {
            // The guild entry belongs to a different guild ID than
            // the one configured (the bot moved guilds): nothing to
            // resume against, and completing it would be a lie.
            outcome.failed.push({ hash: entry.hash, error: 'guild-mismatch' });
            continue;
          }
          outcome.resumed += 1;
          const result = await this.executeGuildInternal('system');
          if (result.completed) outcome.completed += 1;
          else outcome.failed.push({ hash: entry.hash, error: result.error ?? 'PURGE_FAILED' });
          continue;
        }
        const candidates = enumeratePersonCandidates(this.deps.db);
        const matched = candidates.find((candidate) => {
          try {
            return this.deps.tombstones.verifyCandidate('person', candidate, entry);
          } catch {
            return false;
          }
        });
        outcome.resumed += 1;
        if (matched === undefined) {
          // Nothing left to purge: complete the entry. The audit
          // completion entry is deduped by hash, so a purge that
          // crashed after writing it does not write it twice.
          const ageOut = computeAgeOut(this.deps.backupDir, this.deps.clock.now());
          this.completeEntry(
            entry.hash,
            'person',
            'system',
            { ...entry.counts },
            ageOut,
            this.deps.clock.now(),
          );
          this.deps.tombstones.updateEntry(entry.hash, {
            steps: [{ name: 'resume-no-candidate', at: this.deps.clock.now(), counts: {} }],
            updatedAt: this.deps.clock.now(),
          });
          outcome.completed += 1;
          continue;
        }
        const result = this.executePersonInternal(matched, 'system');
        if (result.completed) outcome.completed += 1;
        else outcome.failed.push({ hash: entry.hash, error: result.error ?? 'PURGE_FAILED' });
      } catch (error) {
        const reason =
          error instanceof TombstoneKeyError
            ? 'tombstone-key-unavailable'
            : error instanceof AppError
              ? error.code
              : 'PURGE_FAILED';
        outcome.failed.push({ hash: entry.hash, error: reason });
      }
    }
    return outcome;
  }

  /**
   * Re-apply tombstones after a database restore (P1-25). The
   * restore marker must stand (checked by the caller). Resumes
   * unfinished entries, then re-runs every COMPLETED person entry
   * whose identifier is recoverable from the restored database
   * (data came back with the restore) and every completed guild
   * entry. The caller clears the marker only when this returns
   * with no failures — publishing stays refused while it stands.
   */
  async reapplyAfterRestore(): Promise<ResumeOutcome> {
    const outcome = await this.resumeUnfinished();
    for (const entry of this.deps.tombstones.listEntries()) {
      if (entry.status !== 'completed') continue;
      try {
        if (entry.kind === 'guild') {
          const { hash } = this.deps.tombstones.computeHash('guild', this.deps.guildId);
          if (hash !== entry.hash) continue;
          if (this.guildTotal(this.countGuildRows()) === 0) continue;
          outcome.resumed += 1;
          const result = await this.executeGuildInternal('system');
          if (result.completed) outcome.completed += 1;
          else outcome.failed.push({ hash: entry.hash, error: result.error ?? 'PURGE_FAILED' });
          continue;
        }
        const candidates = enumeratePersonCandidates(this.deps.db);
        const matched = candidates.find((candidate) =>
          this.deps.tombstones.verifyCandidate('person', candidate, entry),
        );
        if (matched === undefined) continue;
        // Data is back: the internal execute re-opens the completed
        // entry when its verification is non-zero.
        if (this.personTotal(this.verifyPerson(matched)) === 0) continue;
        outcome.resumed += 1;
        const result = this.executePersonInternal(matched, 'system');
        if (result.completed) outcome.completed += 1;
        else outcome.failed.push({ hash: entry.hash, error: result.error ?? 'PURGE_FAILED' });
      } catch (error) {
        const reason =
          error instanceof TombstoneKeyError
            ? 'tombstone-key-unavailable'
            : error instanceof AppError
              ? error.code
              : 'PURGE_FAILED';
        outcome.failed.push({ hash: entry.hash, error: reason });
      }
    }
    return outcome;
  }
}
