import type Database from 'better-sqlite3';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ANONYMIZED_ACTOR } from '../../core/constants.js';
import type { Clock } from '../../core/clock.js';
import { AppError, ValidationError } from '../../core/errors.js';
import type { Logger } from '../../core/logger.js';
import { listBackups, readBackupJobHealth } from '../../core/backup.js';
import { BACKUP_PURGE_LOCK_FILENAME, FileLock } from '../../core/file-lock.js';
import type { BackupSnapshotEntry } from '../../core/tombstones.js';
import {
  type TombstoneEntry,
  type TombstoneKind,
  TombstoneKeyError,
  type TombstoneStore,
} from '../../core/tombstones.js';
import type { ConfirmationCodeStore } from '../../core/confirmation-codes.js';
import type { AuditRepository } from '../../db/repositories/audit-repository.js';
import type { SettingsRepository } from '../../db/repositories/settings-repository.js';
import type { ScheduleSlotsRepository } from '../../db/repositories/schedule-slots-repository.js';
import type { ScheduleInstancesRepository } from '../../db/repositories/schedule-instances-repository.js';
import type { OutboxRepository } from '../../db/repositories/outbox-repository.js';
import type { DashboardStateRepository } from '../../db/repositories/dashboard-state-repository.js';
import {
  type DashboardCleanupLocation,
  type DashboardCleanupStore,
} from '../dashboard/cleanup-store.js';
import { escapeLike, hasExactIdentifierLeaf, scrubIdentifier } from '../../db/json-scrub.js';

/**
 * Purge service (Phase 1, Slice 5; Spec §7, Addendum A6/R2-006,
 * plan P1-11/P1-12/P1-24/P1-25/P1-26/P1-27/P1-33/P1-34, D-P1-03,
 * D-P1-04, F-2/F-3/F-5; Issue #12 corrective P1-R20–P1-R24).
 *
 * Deletion is a two-phase, resumable procedure, not a single query:
 *
 *   1. The tombstone entry is durably written (and verified by
 *      re-read from disk) BEFORE any row is touched. The entry IS
 *      the purge state (P1-33) — a crash at any later point leaves
 *      an unfinished entry that the startup resume, or a re-run of
 *      the command, picks up idempotently.
 *   2. Each step runs in its own database transaction (all-or-
 *      nothing per step), records its counts on the entry, and is
 *      idempotent — re-running a step that already ran changes
 *      nothing (the identifier is already gone from that table).
 *   3. Verification runs, then the completion audit is written,
 *      then verification runs AGAIN (P1-R22): the second check
 *      covers the audit row itself, so a completion record can
 *      never reintroduce the target after the zero check. Only
 *      when both pass is the entry marked completed. A purge never
 *      reports completion it did not achieve.
 *   4. The completion audit entry (tombstone hash only, never the
 *      raw identifier) is written before the entry is marked
 *      completed, deduped by hash, so a resumed purge does not
 *      write it twice. Its actor is anonymized when the actor IS
 *      the target (a self-purge), and always `system` for a guild
 *      purge — the guild completion record is exactly one anonymous
 *      row (P1-R24).
 *
 * Attribution vs deletion (D-P1-03, F-2): rows that ARE the
 * person's data (person-only outbox jobs, rows naming the
 * identifier as subject) are deleted outright; shared operational
 * rows (audit entries, settings, schedule instances) survive with
 * the identifier replaced by the `deleted-user` marker, so the
 * record keeps its shape but no longer names anyone.
 *
 * Entry identity across key rotation (P1-R20, D-P1-47): an entry's
 * identity is its STORED hash. Every path that needs an entry for
 * an identifier resolves it by verifying the identifier against
 * the stored entries with ANY loaded key (current + retired) —
 * never by recomputing under the current key, which would strand
 * an entry created under a retired key as a second, parallel
 * deletion that never completes. An entry whose key is gone is
 * unverifiable, and an unverifiable entry is NEVER completed on
 * the basis of "no candidate matched": a missing key is not proof
 * that nothing is left to delete. While an unverifiable unfinished
 * entry exists, no new purge starts at all — a parallel entry
 * could orphan it.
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
 * exactly the fields the verification search covers
 * (`PERSON_COVERAGE` below), so "no candidate matches" is
 * equivalent to "nothing left to purge" — the purge is only ever
 * marked complete after a zero verification, and a zero
 * verification with a known identifier implies no candidate can
 * exist. Re-application fails fast while ANY entry is
 * unverifiable: the restore marker must not clear while a deletion
 * cannot be proven (P1-R20).
 *
 * The raw identifier never appears in a tombstone entry, an audit
 * entry, a log line, or a reply — only the tombstone hash and
 * per-table counts. Confirmation codes are single-use and
 * time-bounded (see `src/core/confirmation-codes.ts`, D-P1-46).
 */

/** A Discord snowflake: 16–20 decimal digits. */
export const IDENTIFIER_PATTERN = /^\d{16,20}$/;
/** Backups age out this many days after the newest backup that could contain the identifier (Spec §7). */
export const AGE_OUT_DAYS = 7;
/** A backup is "still running" when the newest backup is at most this old; older means rotation may be stalled (P1-26). */
export const BACKUP_STALL_MS = 48 * 60 * 60 * 1000;

/**
 * Every field that can name a person's identifier (P1-R22, D-P1-50)
 * — the single source of truth for what the verification search
 * and the restore enumeration cover. The two must cover exactly the
 * same fields, or a row the purge missed would be unrecoverable on
 * restore; keeping one list (and a test that seeds every field and
 * checks both) is how that stays true. `idColumns` hold the
 * identifier as a whole value (attribution); `textColumns` can hold
 * it as a substring (rendered or JSON content). Pure ID-reference
 * columns are deliberately NOT here: `publications.channel_id` /
 * `message_id`, `streams.twitch_stream_id`, `processed_events`
 * `.event_id` and the like name other objects, not the person, and
 * scrubbing them would corrupt records that are not the person's
 * data. Rendered content IS here: a schedule title or category
 * naming the identifier is published on the dashboard every render
 * until scrubbed, and a stream title or category name is published
 * in a recap.
 */
export const PERSON_COVERAGE: ReadonlyArray<{
  table: string;
  idColumns: readonly string[];
  textColumns: readonly string[];
}> = [
  { table: 'audit_log', idColumns: ['actor_id'], textColumns: ['detail'] },
  { table: 'settings', idColumns: ['updated_by'], textColumns: ['value'] },
  { table: 'schedule_slots', idColumns: [], textColumns: ['title', 'category'] },
  {
    table: 'schedule_instances',
    idColumns: ['created_by'],
    textColumns: ['title', 'category', 'note'],
  },
  { table: 'streams', idColumns: [], textColumns: ['title'] },
  { table: 'stream_category_history', idColumns: [], textColumns: ['category_name'] },
  { table: 'outbox_jobs', idColumns: [], textColumns: ['payload'] },
];

/** Per-table counts for a person purge. */
export interface PersonPurgeCounts {
  auditAnonymized: number;
  auditScrubbed: number;
  settingsAnonymized: number;
  settingsScrubbed: number;
  slotsScrubbed: number;
  instancesAnonymized: number;
  instancesScrubbed: number;
  streamsScrubbed: number;
  categoriesScrubbed: number;
  outboxCancelled: number;
  outboxScrubbed: number;
}

const EMPTY_PERSON_COUNTS: PersonPurgeCounts = {
  auditAnonymized: 0,
  auditScrubbed: 0,
  settingsAnonymized: 0,
  settingsScrubbed: 0,
  slotsScrubbed: 0,
  instancesAnonymized: 0,
  instancesScrubbed: 0,
  streamsScrubbed: 0,
  categoriesScrubbed: 0,
  outboxCancelled: 0,
  outboxScrubbed: 0,
};

/** Backup age-out computation (P1-26, P1-R23). */
export interface AgeOutInfo {
  /** When the newest backup that could contain the identifier ages out, or null when no local backups exist or the inventory is unknown. This is a PREDICTION, never verified expiry: the verified state comes only from `verifyBackupExpiry` against the recorded pre-purge snapshot (P1-R23 follow-up, D-P1-57). */
  ageOutAt: number | null;
  /** Whether the PREDICTION is well-founded — the newest backup is fresh and the backup job is healthy. It does not mean the data is gone: a predicted date can still be wrong (rotation stalled after the prediction, an off-host copy), so replies must always call it "predicted". */
  predictionAssured: boolean;
  /** Newest local backup's mtime, or null when there are none or the inventory is unknown. */
  newestBackupAt: number | null;
  /** How many local backup files exist (0 when the inventory is unknown — the count is not known then). */
  backupCount: number;
  /** Whether the inventory was read (`ok`), is genuinely empty (`empty`), or could not be read (`unknown`). Never claim "no backups" on `unknown`. */
  inventory: 'ok' | 'empty' | 'unknown';
  /** The backup files present when this computation ran — recorded on the tombstone entry at completion, so actual expiry can later be verified by checking these files are gone. */
  snapshot: BackupSnapshotEntry[];
}

// Restore stages and checkpointed originals share the purge lock, but live
// beside the database and are not rotated by the nightly backup job.
function purgeInventory(backupDir: string, dataDir?: string) {
  const inventory = listBackups(backupDir);
  if (inventory.state === 'unknown' || dataDir === undefined) return inventory;
  try {
    for (const name of readdirSync(dataDir)) {
      if (
        name.startsWith('.deployment-snapshot-') &&
        (name.endsWith('.db') || name.endsWith('.db.original'))
      )
        inventory.backups.push({ name, mtime: statSync(join(dataDir, name)).mtimeMs });
    }
    inventory.backups.sort((a, b) => b.mtime - a.mtime);
    return inventory;
  } catch {
    return { state: 'unknown' as const, backups: [] };
  }
}

/**
 * Age-out PREDICTION from the backup files on disk: the newest backup
 * that could contain the identifier ages out `AGE_OUT_DAYS` after it
 * was taken, under normal rotation. The prediction is well-founded
 * only when backups are demonstrably still running — the newest
 * backup is < 48 h old AND, when a status directory is given, the
 * backup job's own status record shows a recent successful run. A
 * recent mtime alone cannot prove the job is running (a file can be
 * recent because it was copied), and an unreadable inventory cannot
 * prove anything at all: both make the prediction unassured instead
 * of promised. No local backups means nothing local to age out.
 *
 * This is a prediction, not verified expiry (P1-R23 follow-up,
 * D-P1-57): the date says when the data SHOULD be gone if rotation
 * runs normally from here. Whether it IS gone is proven only by
 * `verifyBackupExpiry` against the snapshot recorded at purge
 * time. Nothing in this function inspects whether the recorded
 * files were actually removed.
 */
export function computeAgeOut(
  backupDir: string,
  now: number,
  opts: { statusDir?: string; dataDir?: string } = {},
): AgeOutInfo {
  const inventory = purgeInventory(backupDir, opts.dataDir);
  if (inventory.state === 'unknown') {
    return {
      ageOutAt: null,
      predictionAssured: false,
      newestBackupAt: null,
      backupCount: 0,
      inventory: 'unknown',
      snapshot: [],
    };
  }
  if (inventory.backups.length === 0) {
    return {
      ageOutAt: null,
      predictionAssured: true,
      newestBackupAt: null,
      backupCount: 0,
      inventory: 'empty',
      snapshot: [],
    };
  }
  const newest = inventory.backups[0];
  if (newest === undefined) {
    return {
      ageOutAt: null,
      predictionAssured: true,
      newestBackupAt: null,
      backupCount: 0,
      inventory: 'empty',
      snapshot: [],
    };
  }
  const restoreFiles = inventory.backups.some((b) => b.name.startsWith('.deployment-snapshot-'));
  const fresh = now - newest.mtime <= BACKUP_STALL_MS;
  let jobHealthy = true;
  if (opts.statusDir !== undefined) {
    jobHealthy = readBackupJobHealth(opts.statusDir, now).healthy;
  }
  return {
    ageOutAt: restoreFiles ? null : newest.mtime + AGE_OUT_DAYS * 24 * 60 * 60 * 1000,
    predictionAssured: !restoreFiles && fresh && jobHealthy,
    newestBackupAt: newest.mtime,
    backupCount: inventory.backups.length,
    inventory: 'ok',
    snapshot: inventory.backups.map((backup) => ({ name: backup.name, mtime: backup.mtime })),
  };
}

/**
 * Actual expiry verification (P1-R23, D-P1-53): have the backups
 * recorded at purge time actually been removed? A date on a reply
 * is a prediction; this is the check. `verified` when every
 * recorded file is gone from the current inventory; `pending`
 * with the files still present; `unknown` when the inventory
 * cannot be read (never "verified" on an unreadable directory) or
 * when no snapshot was recorded (pre-R23 entries) — an absence of
 * evidence is not evidence of expiry.
 */
export function verifyBackupExpiry(
  snapshot: BackupSnapshotEntry[] | undefined,
  backupDir: string,
  dataDir?: string,
): { state: 'verified' | 'pending' | 'unknown'; remaining: string[] } {
  // No snapshot recorded at all (a pre-R23 entry): unknown — an
  // absence of evidence is not evidence of expiry.
  if (
    snapshot === undefined ||
    (dataDir === undefined &&
      snapshot.some((entry) => entry.name.startsWith('.deployment-snapshot-')))
  ) {
    return { state: 'unknown', remaining: [] };
  }
  const inventory = purgeInventory(backupDir, dataDir);
  if (inventory.state === 'unknown') return { state: 'unknown', remaining: [] };
  const present = new Set(inventory.backups.map((backup) => backup.name));
  const restoreFiles = inventory.backups
    .map((backup) => backup.name)
    .filter((name) => name.startsWith('.deployment-snapshot-'));
  if (restoreFiles.length > 0) return { state: 'pending', remaining: restoreFiles };
  // An empty snapshot WAS recorded: no backups existed at purge
  // time, so there is nothing that could contain the identifier —
  // expiry is vacuously verified when no staged restore copy remains.
  if (snapshot.length === 0) return { state: 'verified', remaining: [] };
  const remaining = snapshot.filter((entry) => present.has(entry.name)).map((entry) => entry.name);
  return remaining.length === 0
    ? { state: 'verified', remaining: [] }
    : { state: 'pending', remaining };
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
 * substring of every digit run in the JSON/text fields — exactly
 * the fields in `PERSON_COVERAGE`, which is exactly the fields the
 * verification search covers. This is the set the restore
 * re-application hashes against the tombstones.
 */
export function enumeratePersonCandidates(db: Database.Database): string[] {
  const candidates = new Set<string>();
  for (const coverage of PERSON_COVERAGE) {
    const idSelects = coverage.idColumns.map(
      (column) => `SELECT ${column} AS value FROM ${coverage.table}`,
    );
    if (idSelects.length > 0) {
      const rows = db.prepare(idSelects.join(' UNION ')).all() as { value: string | null }[];
      for (const row of rows) {
        if (row.value !== null && IDENTIFIER_PATTERN.test(row.value)) candidates.add(row.value);
      }
    }
    const textSelects = coverage.textColumns.map(
      (column) => `SELECT ${column} AS value FROM ${coverage.table} WHERE ${column} IS NOT NULL`,
    );
    if (textSelects.length > 0) {
      const rows = db.prepare(textSelects.join(' UNION ALL ')).all() as { value: string | null }[];
      for (const row of rows) {
        if (row.value === null) continue;
        for (const run of row.value.match(/\d+/g) ?? []) {
          for (const candidate of digitSubstrings(run)) candidates.add(candidate);
        }
      }
    }
  }
  return [...candidates];
}

/** What a purge preview carries: the hash, the confirmation code,
 * the per-table counts, and the backup age-out. */
export interface PurgePreview {
  hash: string;
  confirmCode: string;
  /** When the issued code expires (epoch ms). The owner must execute within this window. */
  confirmExpiresAt: number;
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
  /** Person purge only: true when the dashboard re-render job was
   * enqueued after completion. False when it could not be — the
   * live message still shows the pre-purge render until the next
   * dispatch, and the reply must say so rather than imply the
   * Discord-visible content is already scrubbed (P1-R22). */
  dashboardRefreshQueued: boolean;
  /** Guild purge only: the live dashboard message could not be
   * deleted from Discord and needs manual deletion. */
  dashboardMessageManualDelete?: { channelId: string; messageId: string };
  /** Tracked dashboard copies still requiring manual deletion. */
  dashboardCleanupManualDeletes?: DashboardCleanupLocation[];
  /** The cleanup inventory was unreadable, so completion cannot be claimed. */
  dashboardCleanupUnavailable?: boolean;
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
  slots: ScheduleSlotsRepository;
  instances: ScheduleInstancesRepository;
  outbox: OutboxRepository;
  dashboardState: DashboardStateRepository;
  dashboardCleanup: DashboardCleanupStore;
  tombstones: TombstoneStore;
  /** Single-use, time-bounded confirmation codes (P1-R24, D-P1-46). */
  codes: ConfirmationCodeStore;
  logger: Logger;
  clock: Clock;
  /** Directory holding the backup files (BACKUP_DIR). */
  backupDir: string;
  /** Directory holding `backup-status.json` (beside the database) — the backup job's own health record. Optional: without it the age-out assurance falls back to newest-backup mtime only. */
  backupStatusDir?: string;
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
   * Delete a live dashboard message on privacy purge. Returns true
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

/** The guild completion audit action: the one permitted anonymous completion record (P1-R24). */
export const GUILD_PURGE_COMPLETED_ACTION = 'privacy.guild-purge.completed';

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

  private ageOutNow(now: number): AgeOutInfo {
    return computeAgeOut(this.deps.backupDir, now, {
      dataDir: this.deps.tombstones.dir,
      ...(this.deps.backupStatusDir === undefined ? {} : { statusDir: this.deps.backupStatusDir }),
    });
  }

  // -- identity (P1-R20) ------------------------------------------

  /**
   * Resolve the stored entry for an identifier (P1-R20, D-P1-47):
   * verify against ALL loaded keys, so an entry created under a
   * retired key is found under its original hash. Returns undefined
   * only when no stored entry verifies — which is ALSO the answer
   * when the entry's key is gone. Callers must check
   * `hasUnverifiableUnfinished()` before concluding "no entry":
   * an unverifiable entry may be this identifier's, and starting a
   * parallel purge would orphan it.
   */
  private resolvePersonEntry(identifier: string): TombstoneEntry | undefined {
    return this.deps.tombstones.findEntryForIdentifier('person', identifier);
  }

  private resolveGuildEntry(): TombstoneEntry | undefined {
    return this.deps.tombstones.findEntryForIdentifier('guild', this.deps.guildId);
  }

  /** Fail closed before starting a new purge while an unverifiable
   * unfinished entry exists (P1-R20): its identity cannot be
   * established, so a new entry for the same identifier would be a
   * parallel deletion that strands the old one. The owner restores
   * the retired key or acknowledges the loss explicitly. */
  private assertNoUnverifiableUnfinished(): void {
    if (this.deps.tombstones.hasUnverifiableUnfinished()) {
      throw new TombstoneKeyError(
        'Deletion is unavailable: a previous deletion record cannot be verified with the configured keys. Restore the retired key or acknowledge the loss explicitly (see docs/backup-and-restore.md).',
      );
    }
  }

  /**
   * Take the backup/purge exclusion lock (P1-R23 follow-up,
   * D-P1-56), or return null when another process holds it. The
   * lock file lives beside the tombstone ledger (the data dir) —
   * the same path the backup job locks — so a purge and a backup
   * can never be inside their windows at once, in either order.
   * A null return is a fail-closed refusal, not an error: the
   * caller reports 'backup-in-progress' and deletes nothing.
   * Throws (fail closed) only when `flock` itself cannot run —
   * a purge without the exclusion could interleave with a backup.
   */
  private tryAcquireBackupPurgeLock(): FileLock | null {
    const lock = new FileLock(join(this.deps.tombstones.dir, BACKUP_PURGE_LOCK_FILENAME));
    let held: boolean;
    try {
      held = lock.tryAcquire();
    } catch (error) {
      throw new AppError(
        'PURGE_FAILED',
        `The backup/purge exclusion lock could not be taken; refusing to purge without it: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }
    return held ? lock : null;
  }

  // -- person purge -----------------------------------------------

  /** Verification search (R2-006): rows naming the identifier anywhere, per table. Zero everywhere is the only pass. */
  verifyPerson(identifier: string): PersonPurgeCounts {
    return {
      auditAnonymized: this.deps.audit.countNaming(identifier),
      auditScrubbed: 0,
      settingsAnonymized: this.deps.settings.countNaming(identifier),
      settingsScrubbed: 0,
      slotsScrubbed: this.deps.slots.countNaming(identifier),
      instancesAnonymized: this.deps.instances.countNaming(identifier),
      instancesScrubbed: 0,
      streamsScrubbed: this.countStreamTitlesNaming(identifier),
      categoriesScrubbed: this.countCategoryNamesNaming(identifier),
      outboxCancelled: 0,
      outboxScrubbed: this.deps.outbox.countNaming(identifier),
    };
  }

  /** Stream titles naming the identifier (P1-R22): streams have no repository — direct SQL, the same cross-table maintenance pattern as the guild deletes. */
  private countStreamTitlesNaming(identifier: string): number {
    const row = this.deps.db
      .prepare('SELECT COUNT(*) AS n FROM streams WHERE title LIKE ? ESCAPE ?')
      .get(`%${escapeLike(identifier)}%`, '\\') as { n: number };
    return row.n;
  }

  /** Category-history names naming the identifier (P1-R22). */
  private countCategoryNamesNaming(identifier: string): number {
    const row = this.deps.db
      .prepare(
        'SELECT COUNT(*) AS n FROM stream_category_history WHERE category_name LIKE ? ESCAPE ?',
      )
      .get(`%${escapeLike(identifier)}%`, '\\') as { n: number };
    return row.n;
  }

  private personTotal(counts: PersonPurgeCounts): number {
    return (
      counts.auditAnonymized +
      counts.settingsAnonymized +
      counts.slotsScrubbed +
      counts.instancesAnonymized +
      counts.streamsScrubbed +
      counts.categoriesScrubbed +
      counts.outboxScrubbed
    );
  }

  /**
   * Preview a person purge: the hash, the confirmation code, and
   * the counts — before anything is written. A completed entry
   * previews as already-completed (re-running the command confirms
   * instead of re-purging); an unfinished entry previews as
   * resumable. The code is single-use and expires 15 minutes after
   * issue (P1-R24, D-P1-46) — a re-preview invalidates the earlier
   * code. Throws `TombstoneKeyError` when no usable key is
   * configured — the command fails closed before any preview is
   * shown.
   */
  previewPerson(identifier: string): PurgePreview {
    const id = this.validateIdentifier(identifier);
    const now = this.deps.clock.now();
    const existing = this.resolvePersonEntry(id);
    const { hash } =
      existing !== undefined
        ? { hash: existing.hash }
        : this.deps.tombstones.computeHash('person', id);
    const entry = existing ?? this.deps.tombstones.getEntry(hash);
    const counts = this.verifyPerson(id);
    const issued = this.deps.codes.issue(hash, 'person', now);
    return {
      hash,
      confirmCode: issued.code,
      confirmExpiresAt: issued.expiresAt,
      counts: { ...counts },
      total: this.personTotal(counts),
      ageOut: this.ageOutNow(now),
      alreadyCompleted: entry?.status === 'completed' && this.personTotal(counts) === 0,
      resumable: entry !== undefined && entry.status !== 'completed',
    };
  }

  /**
   * Execute a person purge (owner-only, confirmed). The
   * confirmation code must be the live, unused, unexpired code
   * issued for this tombstone hash (P1-R24, D-P1-46) — a code from
   * another preview, an expired code, or a reused code is refused.
   * Runs through the dispatcher's executor so no dispatch is in
   * flight.
   */
  async executePerson(
    identifier: string,
    confirmCode: string,
    actorId: string,
  ): Promise<PurgeResult> {
    const id = this.validateIdentifier(identifier);
    const now = this.deps.clock.now();
    const existing = this.resolvePersonEntry(id);
    const { hash } =
      existing !== undefined
        ? { hash: existing.hash }
        : this.deps.tombstones.computeHash('person', id);
    if (!this.deps.codes.consume(hash, confirmCode, now)) {
      throw new ValidationError(
        'Confirmation does not match this deletion, or it has expired or already been used. Re-run the preview for a fresh code.',
      );
    }
    return this.deps.runExclusive(() => this.executePersonInternal(id, actorId));
  }

  /**
   * The purge itself. Called inside the executor by
   * `executePerson`, and directly by the resume / re-application
   * paths (which already hold the executor or run at startup).
   * Idempotent: a completed entry with a zero verification returns
   * already-completed; a completed entry with a non-zero
   * verification (data came back via restore) re-opens and re-runs.
   * Identity is preserved across key rotation: the entry is
   * resolved by verification against any loaded key, never by
   * recomputing under the current key (P1-R20).
   */
  async executePersonInternal(identifier: string, actorId: string): Promise<PurgeResult> {
    const now = this.deps.clock.now();
    this.assertNoUnverifiableUnfinished();
    const existing = this.resolvePersonEntry(identifier);
    const { hash, keyVersion } =
      existing !== undefined
        ? { hash: existing.hash, keyVersion: existing.keyVersion }
        : this.deps.tombstones.computeHash('person', identifier);
    const ageOut = this.ageOutNow(now);
    const entry = existing ?? this.deps.tombstones.getEntry(hash);
    const preCounts = this.verifyPerson(identifier);
    if (entry?.status === 'completed' && this.personTotal(preCounts) === 0) {
      return this.withDashboardCleanup({
        hash,
        completed: true,
        alreadyCompleted: true,
        counts: { ...EMPTY_PERSON_COUNTS },
        remaining: { ...EMPTY_PERSON_COUNTS },
        ageOut,
        dashboardRefreshQueued: false,
      });
    }
    // Cross-process exclusion (P1-R23 follow-up, D-P1-56): the
    // purge holds the same lock the backup job holds across its
    // snapshot-through-rename window, from before the entry is
    // written through the completion snapshot. A backup that
    // renames into place during this window is included in the
    // snapshot; a backup snapshotting pre-purge rows either lands
    // before this lock (included) or after it (post-purge data).
    // When the lock is held, the purge fails closed with
    // 'backup-in-progress' and deletes nothing — the next run
    // retries and snapshots whatever landed meanwhile.
    const lock = this.tryAcquireBackupPurgeLock();
    if (lock === null) {
      this.deps.logger.error(
        { tombstoneHash: hash },
        'person purge refused: the backup/purge exclusion lock is held by another process',
      );
      return {
        hash,
        completed: false,
        alreadyCompleted: false,
        counts: { ...EMPTY_PERSON_COUNTS },
        remaining: { ...preCounts },
        ageOut,
        error: 'backup-in-progress',
        dashboardRefreshQueued: false,
      };
    }
    try {
      // The normal scrub would replace routing evidence or cancel this job.
      // Leave the purge unstarted so reconciliation remains available.
      const unresolved = this.deps.outbox.countUnresolvedAnnouncementSends(identifier);
      if (unresolved > 0) {
        return {
          hash,
          completed: false,
          alreadyCompleted: false,
          counts: { ...EMPTY_PERSON_COUNTS },
          remaining: { ...preCounts, unresolvedAnnouncementSends: unresolved },
          ageOut,
          error: 'announcement-outcome-unresolved',
          dashboardRefreshQueued: false,
        };
      }
      return await this.withDashboardCleanup(
        this.executePersonLocked(identifier, actorId, hash, keyVersion, entry, ageOut, now),
      );
    } finally {
      lock.release();
    }
  }

  /**
   * The purge work itself, run only while the backup/purge
   * exclusion lock is held (see `executePersonInternal`). Writes
   * the entry, deletes/scrubs every identifier-bearing field,
   * verifies to zero, writes the completion audit, re-verifies,
   * then snapshots the backup inventory for expiry verification.
   * The entry is written before any row is purged, so a crash
   * after this point is resumable from the entry itself (P1-33).
   */
  private executePersonLocked(
    identifier: string,
    actorId: string,
    hash: string,
    keyVersion: string,
    existingEntry: TombstoneEntry | undefined,
    initialAgeOut: AgeOutInfo,
    now: number,
  ): PurgeResult {
    let entry = existingEntry;
    let ageOut = initialAgeOut;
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
    const failed = (reason: string, remaining: PersonPurgeCounts): PurgeResult => {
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
      return {
        hash,
        completed: false,
        alreadyCompleted: false,
        counts: { ...counts },
        remaining: { ...remaining },
        ageOut,
        error: reason,
        dashboardRefreshQueued: false,
      };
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

      // Step 3 — templates: scrub rendered title/category (P1-R22).
      const slotCounts = this.deps.db.transaction(() => {
        const scrubbed = this.deps.slots.scrubContent(identifier, this.deps.clock.now());
        return { slotsScrubbed: scrubbed };
      })();
      recordStep('slots', slotCounts);

      // Step 4 — instances: anonymize created_by, scrub notes and rendered titles/categories.
      const instanceCounts = this.deps.db.transaction(() => {
        const anonymized = this.deps.instances.anonymizeCreatedBy(identifier);
        const notesScrubbed = this.deps.instances.scrubNotes(identifier, this.deps.clock.now());
        const titlesScrubbed = this.deps.instances.scrubTitles(identifier, this.deps.clock.now());
        return {
          instancesAnonymized: anonymized,
          instancesScrubbed: notesScrubbed + titlesScrubbed,
        };
      })();
      recordStep('instances', instanceCounts);

      // Step 5 — streams + category history: scrub rendered titles/names (P1-R22, direct SQL — no repositories).
      const streamCounts = this.deps.db.transaction(() => {
        const streamsScrubbed = this.deps.db
          .prepare('UPDATE streams SET title = REPLACE(title, ?, ?) WHERE title LIKE ? ESCAPE ?')
          .run(identifier, ANONYMIZED_ACTOR, `%${escapeLike(identifier)}%`, '\\').changes;
        const categoriesScrubbed = this.deps.db
          .prepare(
            'UPDATE stream_category_history SET category_name = REPLACE(category_name, ?, ?) WHERE category_name LIKE ? ESCAPE ?',
          )
          .run(identifier, ANONYMIZED_ACTOR, `%${escapeLike(identifier)}%`, '\\').changes;
        return { streamsScrubbed, categoriesScrubbed };
      })();
      recordStep('streams', streamCounts);

      // Step 6 — outbox: person-only jobs cancelled, shared jobs scrubbed.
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
          if (
            personOnly &&
            this.deps.outbox.cancelJob(job.id, scrubbedPayload, this.deps.clock.now())
          ) {
            cancelled += 1;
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
      return failed(reason, this.verifyPerson(identifier));
    }

    // Verification, then the completion audit, then verification
    // AGAIN (P1-R22): the second check covers the audit row itself,
    // so a completion record can never reintroduce the target after
    // the zero check. Only when both pass is the entry completed.
    const remaining = this.verifyPerson(identifier);
    if (this.personTotal(remaining) !== 0) {
      return failed('verification-nonzero', remaining);
    }
    const auditRowId = this.writeCompletionAudit(
      hash,
      'person',
      actorId,
      identifier,
      { ...counts },
      ageOut,
      now,
    );
    const remainingAfterAudit = this.verifyPerson(identifier);
    if (this.personTotal(remainingAfterAudit) !== 0) {
      // The completion record itself named the target: remove it
      // (it must never exist for an incomplete purge) and fail.
      this.deps.db.prepare('DELETE FROM audit_log WHERE id = ?').run(auditRowId);
      return failed('verification-nonzero', remainingAfterAudit);
    }

    // Fresh age-out + backup snapshot at completion (P1-R23): the
    // snapshot is the list of backups that could contain the
    // identifier, so actual expiry can later be verified by
    // checking these files are gone.
    ageOut = this.ageOutNow(this.deps.clock.now());
    this.markEntryCompleted(hash, { ...counts }, ageOut, this.deps.clock.now());
    // Re-render the live dashboard from scrubbed state: the old
    // message still shows the pre-purge render until an edit lands.
    // Best effort — a missed enqueue is covered by the 5-min tick
    // re-checking, and the purge itself is already complete. The
    // reply must say whether the refresh was queued, not imply the
    // Discord-visible content is already scrubbed (P1-R22).
    let refreshQueued = false;
    try {
      this.deps.db.transaction(() => {
        this.deps.outbox.enqueueDashboardEdit(this.deps.guildId, 'privacy-purge');
      })();
      refreshQueued = true;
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
      dashboardRefreshQueued: refreshQueued,
    };
  }

  private async withDashboardCleanup(result: PurgeResult): Promise<PurgeResult> {
    let locations: DashboardCleanupLocation[];
    try {
      locations = this.deps.dashboardCleanup.list(this.deps.guildId);
    } catch (error) {
      this.deps.logger.error(
        { tombstoneHash: result.hash, error: error instanceof Error ? error.message : 'unknown' },
        'person purge could not read the dashboard cleanup inventory',
      );
      return {
        ...result,
        completed: false,
        alreadyCompleted: false,
        error: 'dashboard-cleanup-unavailable',
        dashboardCleanupUnavailable: true,
      };
    }
    const cleanup = await this.cleanupDashboardLocations(locations);
    if (cleanup.unavailable) {
      return {
        ...result,
        completed: false,
        alreadyCompleted: false,
        error: 'dashboard-cleanup-unavailable',
        dashboardCleanupUnavailable: true,
        dashboardCleanupManualDeletes: cleanup.unresolved,
      };
    }
    return {
      ...result,
      ...(cleanup.unresolved.length === 0
        ? {}
        : { dashboardCleanupManualDeletes: cleanup.unresolved }),
    };
  }

  private async cleanupDashboardLocations(
    locations: readonly DashboardCleanupLocation[],
  ): Promise<{ unresolved: DashboardCleanupLocation[]; unavailable: boolean }> {
    const unique = [
      ...new Map(
        locations.map((location) => [
          `${location.guildId}:${location.channelId}:${location.messageId}`,
          location,
        ]),
      ).values(),
    ];
    try {
      this.deps.dashboardCleanup.record(unique);
    } catch (error) {
      this.deps.logger.error(
        { error: error instanceof Error ? error.message : 'unknown' },
        'privacy purge could not durably record dashboard cleanup locations',
      );
      return { unresolved: unique, unavailable: true };
    }
    const unresolved: DashboardCleanupLocation[] = [];
    for (const location of unique) {
      if (!(await this.tryDeleteDashboardMessage(location))) {
        unresolved.push(location);
        continue;
      }
      try {
        this.deps.dashboardCleanup.resolve(location);
      } catch (error) {
        this.deps.logger.error(
          { error: error instanceof Error ? error.message : 'unknown' },
          'privacy purge could not resolve a deleted dashboard cleanup location',
        );
        unresolved.push(location);
      }
    }
    return { unresolved, unavailable: false };
  }

  /**
   * Write the completion audit entry (hash only — deduped by hash,
   * so a resumed purge does not write it twice) and return its row
   * id. The actor is anonymized when the actor IS the target (a
   * self-purge would otherwise reintroduce the identifier in the
   * actor column); a guild purge is always `system` (P1-R24: the
   * one permitted anonymous completion record). The detail carries
   * the hash and counts only — never the raw identifier.
   */
  private writeCompletionAudit(
    hash: string,
    kind: TombstoneKind,
    actorId: string,
    identifier: string | null,
    counts: Record<string, number>,
    ageOut: AgeOutInfo,
    now: number,
  ): number {
    const existing = this.deps.db
      .prepare('SELECT id FROM audit_log WHERE detail LIKE ? ESCAPE ? ORDER BY id LIMIT 1')
      .get(`%${escapeLike(hash)}%`, '\\') as { id: number } | undefined;
    if (existing !== undefined) return existing.id;
    const actor =
      kind === 'guild'
        ? 'system'
        : identifier !== null && actorId === identifier
          ? ANONYMIZED_ACTOR
          : actorId;
    return this.deps.audit.record({
      actorId: actor,
      action: kind === 'person' ? 'privacy.purge.completed' : GUILD_PURGE_COMPLETED_ACTION,
      detail: {
        tombstoneHash: hash,
        counts,
        ageOutAt: ageOut.ageOutAt === null ? null : new Date(ageOut.ageOutAt).toISOString(),
        predictionAssured: ageOut.predictionAssured,
        at: new Date(now).toISOString(),
      },
    });
  }

  /** Mark an entry completed and record the backup snapshot + age-out. The audit entry is written first (see `writeCompletionAudit`); the entry is the gate, and a resume re-checks the audit before writing again. */
  private markEntryCompleted(
    hash: string,
    counts: Record<string, number>,
    ageOut: AgeOutInfo,
    now: number,
  ): void {
    const patch: Partial<Omit<TombstoneEntry, 'backupsAtPurge'>> & {
      backupsAtPurge?: TombstoneEntry['backupsAtPurge'] | undefined;
    } = {
      status: 'completed',
      completedAt: now,
      predictionAssured: ageOut.predictionAssured,
      counts: { ...counts },
      updatedAt: now,
      backupsAtPurge:
        ageOut.inventory === 'unknown'
          ? undefined
          : ageOut.snapshot.map((snapshot) => ({ ...snapshot })),
    };
    if (ageOut.ageOutAt !== null) patch.ageOutAt = ageOut.ageOutAt;
    this.deps.tombstones.updateEntry(hash, patch);
    this.deps.logger.info({ tombstoneHash: hash, counts }, 'purge completed and verified');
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
   * Row counts excluding the permitted anonymous completion record
   * (P1-R24): after a guild purge, exactly one audit row remains —
   * the completion record. A re-run must see "nothing left to
   * delete" instead of "one row left", or the purge could never
   * report already-completed. The completion record is identified
   * by its action + the tombstone hash in its detail.
   */
  private countGuildRowsExcludingCompletion(hash: string): Record<string, number> {
    const counts = this.countGuildRows();
    const completionRows = this.deps.db
      .prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = ? AND detail LIKE ? ESCAPE ?`)
      .get(GUILD_PURGE_COMPLETED_ACTION, `%${escapeLike(hash)}%`, '\\') as { n: number };
    counts['audit_log'] = Math.max(0, (counts['audit_log'] ?? 0) - completionRows.n);
    return counts;
  }

  /**
   * Verify a guild purge AFTER the completion audit is written
   * (P1-R24): every table empty except `audit_log`, which holds
   * exactly one row — the anonymous completion record for this
   * hash. Any other state means the purge did not complete.
   */
  private verifyGuildCompletion(hash: string): boolean {
    const counts = this.countGuildRows();
    for (const [table, n] of Object.entries(counts)) {
      if (table === 'audit_log') {
        if (n !== 1) return false;
      } else if (n !== 0) {
        return false;
      }
    }
    const row = this.deps.db.prepare('SELECT action, detail FROM audit_log LIMIT 1').get() as
      | { action: string; detail: string }
      | undefined;
    if (row === undefined || row.action !== GUILD_PURGE_COMPLETED_ACTION) return false;
    try {
      const detail = JSON.parse(row.detail) as { tombstoneHash?: unknown };
      return detail.tombstoneHash === hash;
    } catch {
      return false;
    }
  }

  /**
   * Whether the guild purge gate is on. The command handler checks
   * this directly on the execute path so it does not have to
   * preview (and thereby re-issue the single-use confirmation
   * code) before executing (P1-R24, D-P1-46).
   */
  guildPurgeEnabled(): boolean {
    return this.deps.isGuildPurgeEnabled();
  }

  /**
   * Preview a guild purge. Returns `enabled: false` when the
   * `guild_purge_enabled` setting is not true — the command then
   * refuses without showing counts. A completed entry previews as
   * already-completed (the only remaining row is the anonymous
   * completion record); an unfinished entry as resumable.
   */
  previewGuild(): PurgePreview & { enabled: boolean } {
    const enabled = this.deps.isGuildPurgeEnabled();
    const now = this.deps.clock.now();
    const existing = this.resolveGuildEntry();
    const { hash } =
      existing !== undefined
        ? { hash: existing.hash }
        : this.deps.tombstones.computeHash('guild', this.deps.guildId);
    const entry = existing ?? this.deps.tombstones.getEntry(hash);
    const counts = this.countGuildRows();
    const ageOut = this.ageOutNow(now);
    // No code is issued while the gate is off: issuing one would
    // invalidate a live code from an earlier enabled preview, and
    // the disabled preview never shows a code anyway.
    const issued = enabled ? this.deps.codes.issue(hash, 'guild', now) : null;
    return {
      enabled,
      hash,
      confirmCode: issued?.code ?? '',
      confirmExpiresAt: issued?.expiresAt ?? now,
      counts,
      total: this.guildTotal(counts),
      ageOut,
      alreadyCompleted:
        entry?.status === 'completed' &&
        this.guildTotal(this.countGuildRowsExcludingCompletion(hash)) === 0,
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
   * unwired, the location is persisted on the entry and the reply
   * lists it for manual deletion. Re-running a completed guild
   * purge is idempotent: when the only remaining row is the
   * anonymous completion record, it reports already-completed
   * (P1-R24). A restore re-purges the guild rows (the tombstone
   * persists); the completion record is re-written exactly once.
   */
  async executeGuild(confirmCode: string, actorId: string): Promise<PurgeResult> {
    if (!this.deps.isGuildPurgeEnabled()) {
      throw new ValidationError(
        'Guild purge is disabled. An owner must set guild_purge_enabled to true first.',
      );
    }
    const now = this.deps.clock.now();
    const existing = this.resolveGuildEntry();
    const { hash } =
      existing !== undefined
        ? { hash: existing.hash }
        : this.deps.tombstones.computeHash('guild', this.deps.guildId);
    if (!this.deps.codes.consume(hash, confirmCode, now)) {
      throw new ValidationError(
        'Confirmation does not match this deletion, or it has expired or already been used. Re-run the preview for a fresh code.',
      );
    }
    return this.deps.runExclusive(() => this.executeGuildInternal(actorId));
  }

  /**
   * The command path for a guild purge, run inside the dispatcher's
   * executor turn. Re-checks the guild-purge gate HERE — not just
   * in `executeGuild` before the executor — because the gate can
   * close while the command waits for its turn (P1-R24 follow-up,
   * D-P1-59): the owner may have disabled the purge, or an earlier
   * guild purge may have deleted the `guild_purge_enabled` setting
   * itself. A gate that closed while waiting refuses the purge
   * with nothing deleted; the already-consumed confirmation code
   * is spent, and the owner re-previews for a fresh one. System
   * resume / re-application must NOT call this method — it uses
   * `executeGuildRecovery` instead, which bypasses the gate
   * explicitly (a completed guild purge deletes the gate setting,
   * so the gate can never be on when a resume runs).
   */
  private async executeGuildInternal(
    actorId: string,
    opts: { recovery?: boolean } = {},
  ): Promise<PurgeResult> {
    if (opts.recovery !== true && !this.deps.isGuildPurgeEnabled()) {
      throw new ValidationError(
        'Guild purge is disabled. An owner must set guild_purge_enabled to true first.',
      );
    }
    const now = this.deps.clock.now();
    this.assertNoUnverifiableUnfinished();
    const existing = this.resolveGuildEntry();
    const { hash, keyVersion } =
      existing !== undefined
        ? { hash: existing.hash, keyVersion: existing.keyVersion }
        : this.deps.tombstones.computeHash('guild', this.deps.guildId);
    const ageOut = this.ageOutNow(now);
    const preCounts = this.countGuildRowsExcludingCompletion(hash);
    const entry = existing ?? this.deps.tombstones.getEntry(hash);
    if (entry?.status === 'completed' && this.guildTotal(preCounts) === 0) {
      // An outstanding manual delete is retried even on the
      // already-completed path (P1-R22, D-P1-52): the purge is done
      // except for the Discord-visible message, and the entry is
      // the only record of where it is. A failed retry keeps the
      // location and reports it again — the reply must not claim
      // the message is gone when it is not.
      let manualDelete = entry.manualDelete === undefined ? undefined : { ...entry.manualDelete };
      let locations: DashboardCleanupLocation[];
      try {
        locations = this.deps.dashboardCleanup.list(this.deps.guildId);
      } catch (error) {
        this.deps.logger.error(
          { tombstoneHash: hash, error: error instanceof Error ? error.message : 'unknown' },
          'guild purge could not read the dashboard cleanup inventory',
        );
        return {
          hash,
          completed: false,
          alreadyCompleted: false,
          counts: {},
          remaining: {},
          ageOut,
          error: 'dashboard-cleanup-unavailable',
          dashboardRefreshQueued: false,
          dashboardCleanupUnavailable: true,
          ...(manualDelete === undefined ? {} : { dashboardMessageManualDelete: manualDelete }),
        };
      }
      if (manualDelete !== undefined) {
        locations.push({ guildId: this.deps.guildId, ...manualDelete });
      }
      const cleanup = await this.cleanupDashboardLocations(locations);
      if (cleanup.unavailable) {
        return {
          hash,
          completed: false,
          alreadyCompleted: false,
          counts: {},
          remaining: {},
          ageOut,
          error: 'dashboard-cleanup-unavailable',
          dashboardRefreshQueued: false,
          dashboardCleanupUnavailable: true,
          ...(cleanup.unresolved.length === 0
            ? {}
            : { dashboardCleanupManualDeletes: cleanup.unresolved }),
          ...(manualDelete === undefined ? {} : { dashboardMessageManualDelete: manualDelete }),
        };
      }
      const legacyPending =
        manualDelete !== undefined &&
        cleanup.unresolved.some(
          (location) =>
            location.channelId === manualDelete?.channelId &&
            location.messageId === manualDelete?.messageId,
        );
      if (manualDelete !== undefined && !legacyPending) {
        this.deps.tombstones.updateEntry(hash, { manualDelete: undefined, updatedAt: now });
        manualDelete = undefined;
      }
      return {
        hash,
        completed: true,
        alreadyCompleted: true,
        counts: {},
        remaining: {},
        ageOut,
        dashboardRefreshQueued: false,
        ...(cleanup.unresolved.length === 0
          ? {}
          : { dashboardCleanupManualDeletes: cleanup.unresolved }),
        ...(manualDelete === undefined ? {} : { dashboardMessageManualDelete: manualDelete }),
      };
    }
    // Cross-process exclusion (P1-R23 follow-up, D-P1-56): same
    // lock as the person purge — held from before the entry is
    // written through the completion snapshot, so a backup cannot
    // interleave with the guild deletion either. When the lock is
    // held, the purge fails closed with 'backup-in-progress' and
    // deletes nothing.
    const lock = this.tryAcquireBackupPurgeLock();
    if (lock === null) {
      this.deps.logger.error(
        { tombstoneHash: hash },
        'guild purge refused: the backup/purge exclusion lock is held by another process',
      );
      return {
        hash,
        completed: false,
        alreadyCompleted: false,
        counts: {},
        remaining: { ...preCounts },
        ageOut,
        error: 'backup-in-progress',
        dashboardRefreshQueued: false,
      };
    }
    try {
      // Keep the job and reservation intact until the possible remote send
      // can be reconciled. A new tombstone here would block that reconciliation.
      const unresolved = this.deps.outbox.countUnresolvedAnnouncementSends();
      if (unresolved > 0) {
        return {
          hash,
          completed: false,
          alreadyCompleted: false,
          counts: {},
          remaining: { ...preCounts, unresolvedAnnouncementSends: unresolved },
          ageOut,
          error: 'announcement-outcome-unresolved',
          dashboardRefreshQueued: false,
        };
      }
      return await this.executeGuildLocked(actorId, hash, keyVersion, entry, ageOut, now);
    } finally {
      lock.release();
    }
  }

  /**
   * The system recovery path for a guild purge (P1-R24 follow-up,
   * D-P1-59): startup resume and restore re-application. It
   * bypasses the guild-purge gate EXPLICITLY — a completed guild
   * purge deletes the `guild_purge_enabled` setting itself, so the
   * gate can never be on when a resume runs, and a restore
   * re-purge must complete even though the setting is gone. The
   * bypass is recorded as a `recovery-bypass` step on the
   * tombstone entry (when one exists) and logged, so it is visible
   * in the durable record — never an implicit skip. No audit_log
   * row is written for the bypass: the guild purge deletes audit
   * rows, and `verifyGuildCompletion` requires exactly one audit
   * row (the anonymous completion record).
   */
  async executeGuildRecovery(): Promise<PurgeResult> {
    const now = this.deps.clock.now();
    const entry = this.resolveGuildEntry();
    if (entry !== undefined) {
      this.deps.tombstones.updateEntry(entry.hash, {
        steps: [{ name: 'recovery-bypass', at: now, counts: {} }],
        updatedAt: now,
      });
    }
    this.deps.logger.warn(
      { tombstoneHash: entry?.hash ?? 'none' },
      'guild purge recovery bypasses the guild-purge gate: the gate setting is itself a guild row, so a resume or restore re-purge cannot require it to be on',
    );
    return this.executeGuildInternal('system', { recovery: true });
  }
  /**
   * The guild purge work itself, run only while the backup/purge
   * exclusion lock is held (see `executeGuildInternal`). Deletes
   * the live dashboard message best-effort first (the state row
   * holds its location), then every guild row, verifies to the
   * single anonymous completion record, and snapshots the backup
   * inventory for expiry verification. The entry is written before
   * any row is purged, so a crash after this point is resumable
   * from the entry itself (P1-33).
   */
  private async executeGuildLocked(
    actorId: string,
    hash: string,
    keyVersion: string,
    existingEntry: TombstoneEntry | undefined,
    initialAgeOut: AgeOutInfo,
    now: number,
  ): Promise<PurgeResult> {
    let entry = existingEntry;
    let ageOut = initialAgeOut;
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
    let manualDelete: { channelId: string; messageId: string } | undefined =
      entry.manualDelete === undefined ? undefined : { ...entry.manualDelete };
    let manualDeletes: DashboardCleanupLocation[] = [];
    let cleanupUnavailable = false;
    const failed = (reason: string, remaining: Record<string, number>): PurgeResult => {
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
      return {
        hash,
        completed: false,
        alreadyCompleted: false,
        counts: { ...counts },
        remaining,
        ageOut,
        error: reason,
        dashboardRefreshQueued: false,
        ...(manualDeletes.length === 0 ? {} : { dashboardCleanupManualDeletes: manualDeletes }),
        ...(cleanupUnavailable ? { dashboardCleanupUnavailable: true } : {}),
        ...(manualDelete === undefined ? {} : { dashboardMessageManualDelete: manualDelete }),
      };
    };

    // Step 0 — durably track all dashboard locations BEFORE the
    // state row is deleted. This includes copies displaced by an
    // earlier replacement-first rebuild in another channel.
    let pendingLocations: DashboardCleanupLocation[];
    try {
      pendingLocations = this.deps.dashboardCleanup.list(this.deps.guildId);
    } catch (error) {
      cleanupUnavailable = true;
      this.deps.logger.error(
        { tombstoneHash: hash, error: error instanceof Error ? error.message : 'unknown' },
        'guild purge could not read the dashboard cleanup inventory',
      );
      return failed('dashboard-cleanup-unavailable', this.countGuildRows());
    }
    const state = this.deps.dashboardState.get(this.deps.guildId);
    const cleanupTargets = [
      ...pendingLocations,
      ...(manualDelete === undefined ? [] : [{ guildId: this.deps.guildId, ...manualDelete }]),
      ...(state?.channel_id === null ||
      state?.channel_id === undefined ||
      state.message_id === null ||
      state.message_id === undefined
        ? []
        : [
            {
              guildId: this.deps.guildId,
              channelId: state.channel_id,
              messageId: state.message_id,
            },
          ]),
    ];
    const uniqueTargets = [
      ...new Map(
        cleanupTargets.map((location) => [
          `${location.guildId}:${location.channelId}:${location.messageId}`,
          location,
        ]),
      ).values(),
    ];
    const cleanup = await this.cleanupDashboardLocations(uniqueTargets);
    manualDeletes = cleanup.unresolved;
    cleanupUnavailable = cleanup.unavailable;
    if (cleanupUnavailable) {
      return failed('dashboard-cleanup-unavailable', this.countGuildRows());
    }
    const nextManual = manualDeletes[0];
    if (
      nextManual === undefined ||
      manualDelete?.channelId !== nextManual.channelId ||
      manualDelete?.messageId !== nextManual.messageId
    ) {
      manualDelete =
        nextManual === undefined
          ? undefined
          : { channelId: nextManual.channelId, messageId: nextManual.messageId };
      this.deps.tombstones.updateEntry(hash, {
        manualDelete,
        updatedAt: this.deps.clock.now(),
      });
    }
    recordStep('dashboard-messages', {
      deleted: uniqueTargets.length - manualDeletes.length,
      manualDelete: manualDeletes.length,
    });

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
      return failed(reason, this.countGuildRows());
    }

    const remaining = this.countGuildRows();
    if (this.guildTotal(remaining) !== 0) {
      return failed('verification-nonzero', remaining);
    }

    // Completion audit (anonymous, exactly one — P1-R24), then
    // verification AFTER it: the final state must be every table
    // empty except the single anonymous completion record.
    const auditRowId = this.writeCompletionAudit(
      hash,
      'guild',
      actorId,
      null,
      { ...counts },
      ageOut,
      now,
    );
    if (!this.verifyGuildCompletion(hash)) {
      this.deps.db.prepare('DELETE FROM audit_log WHERE id = ?').run(auditRowId);
      return failed('verification-nonzero', this.countGuildRows());
    }

    ageOut = this.ageOutNow(this.deps.clock.now());
    this.markEntryCompleted(hash, { ...counts }, ageOut, this.deps.clock.now());
    const result: PurgeResult = {
      hash,
      completed: true,
      alreadyCompleted: false,
      counts: { ...counts },
      remaining: {},
      ageOut,
      dashboardRefreshQueued: false,
    };
    if (manualDeletes.length > 0) result.dashboardCleanupManualDeletes = manualDeletes;
    if (manualDelete !== undefined) result.dashboardMessageManualDelete = manualDelete;
    return result;
  }

  /** Best-effort live dashboard delete (guild purge). True when deleted or already gone; false on any other Discord error or when unwired. Never throws. */
  private async tryDeleteDashboardMessage(location: {
    channelId: string;
    messageId: string;
  }): Promise<boolean> {
    if (this.deps.deleteDashboardMessage === undefined) return false;
    try {
      return await this.deps.deleteDashboardMessage(location.channelId, location.messageId);
    } catch {
      return false;
    }
  }

  // -- resume + restore re-application ------------------------------

  /**
   * Resume every unfinished purge (P1-33/34). Person entries are
   * resumed by enumerating candidates from the current database
   * and re-running the purge for the one matching the hash; when
   * no candidate matches, the enumeration proves nothing is left
   * to purge (it covers exactly the verification fields) — BUT
   * only when the entry IS verifiable (P1-R20): an unverifiable
   * entry can match no candidate simply because its key is gone,
   * and completing it on that basis would be a lie. Guild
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
          if (!this.deps.tombstones.isVerifiable(entry)) {
            outcome.failed.push({ hash: entry.hash, error: 'tombstone-key-unavailable' });
            continue;
          }
          if (!this.deps.tombstones.verifyCandidate('guild', this.deps.guildId, entry)) {
            // The guild entry belongs to a different guild ID than
            // the one configured (the bot moved guilds): nothing to
            // resume against, and completing it would be a lie.
            outcome.failed.push({ hash: entry.hash, error: 'guild-mismatch' });
            continue;
          }
          outcome.resumed += 1;
          const result = await this.executeGuildRecovery();
          if (result.completed) outcome.completed += 1;
          else outcome.failed.push({ hash: entry.hash, error: result.error ?? 'PURGE_FAILED' });
          continue;
        }
        if (!this.deps.tombstones.isVerifiable(entry)) {
          // A missing key is not "no candidate": the identifier
          // cannot be recovered, so the entry cannot be completed.
          outcome.failed.push({ hash: entry.hash, error: 'tombstone-key-unavailable' });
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
          let cleanupLocations: DashboardCleanupLocation[];
          try {
            cleanupLocations = this.deps.dashboardCleanup.list(this.deps.guildId);
          } catch {
            outcome.failed.push({ hash: entry.hash, error: 'dashboard-cleanup-unavailable' });
            continue;
          }
          const cleanup = await this.cleanupDashboardLocations(cleanupLocations);
          if (cleanup.unavailable || cleanup.unresolved.length > 0) {
            outcome.failed.push({
              hash: entry.hash,
              error: cleanup.unavailable
                ? 'dashboard-cleanup-unavailable'
                : 'dashboard-cleanup-unresolved',
            });
            continue;
          }
          // Nothing left to purge: complete the entry. The audit
          // completion entry is deduped by hash, so a purge that
          // crashed after writing it does not write it twice. The
          // entry is verifiable (checked above), so "no candidate"
          // is a proof, not an assumption.
          const ageOut = this.ageOutNow(this.deps.clock.now());
          this.writeCompletionAudit(
            entry.hash,
            'person',
            'system',
            null,
            { ...entry.counts },
            ageOut,
            this.deps.clock.now(),
          );
          this.markEntryCompleted(entry.hash, { ...entry.counts }, ageOut, this.deps.clock.now());
          this.deps.tombstones.updateEntry(entry.hash, {
            steps: [{ name: 'resume-no-candidate', at: this.deps.clock.now(), counts: {} }],
            updatedAt: this.deps.clock.now(),
          });
          outcome.completed += 1;
          continue;
        }
        const result = await this.executePersonInternal(matched, 'system');
        if (result.completed && result.dashboardCleanupManualDeletes === undefined) {
          outcome.completed += 1;
        } else {
          outcome.failed.push({
            hash: entry.hash,
            error:
              result.error ??
              (result.dashboardCleanupManualDeletes !== undefined
                ? 'dashboard-cleanup-unresolved'
                : 'PURGE_FAILED'),
          });
        }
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
   * restore marker must stand (checked by the caller). Fails fast
   * while ANY entry is unverifiable (P1-R20): the marker must not
   * clear while a deletion cannot be proven, because a restore
   * could have brought back data the bot can no longer detect.
   * Otherwise resumes unfinished entries, then re-runs every
   * COMPLETED person entry whose identifier is recoverable from
   * the restored database (data came back with the restore) and
   * every completed guild entry. The caller clears the marker only
   * when this returns with no failures — publishing stays refused
   * while it stands.
   */
  async reapplyAfterRestore(): Promise<ResumeOutcome> {
    const unverifiable = this.deps.tombstones.listUnverifiable();
    if (unverifiable.length > 0) {
      return {
        resumed: 0,
        completed: 0,
        failed: unverifiable.map((entry) => ({
          hash: entry.hash,
          error: 'tombstone-key-unavailable',
        })),
      };
    }
    const outcome = await this.resumeUnfinished();
    for (const entry of this.deps.tombstones.listEntries()) {
      if (entry.status !== 'completed') continue;
      try {
        if (entry.kind === 'guild') {
          if (!this.deps.tombstones.verifyCandidate('guild', this.deps.guildId, entry)) continue;
          // A completed entry with no rows left is done — unless a
          // manual Discord delete is still outstanding (P1-R22,
          // D-P1-52): the re-purge retries it even when the data is
          // already gone.
          if (
            this.guildTotal(this.countGuildRowsExcludingCompletion(entry.hash)) === 0 &&
            entry.manualDelete === undefined
          ) {
            continue;
          }
          outcome.resumed += 1;
          const result = await this.executeGuildRecovery();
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
        const result = await this.executePersonInternal(matched, 'system');
        if (result.completed && result.dashboardCleanupManualDeletes === undefined) {
          outcome.completed += 1;
        } else {
          outcome.failed.push({
            hash: entry.hash,
            error:
              result.error ??
              (result.dashboardCleanupManualDeletes !== undefined
                ? 'dashboard-cleanup-unresolved'
                : 'PURGE_FAILED'),
          });
        }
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
   * Actual backup-expiry check for a completed purge (P1-R23):
   * have the backups recorded at purge time actually been removed?
   * Used by the monthly verification (runbook) and by a re-run of
   * the purge command. `unknown` when no snapshot was recorded or
   * the inventory cannot be read — never "verified" on an absence
   * of evidence.
   */
  checkBackupExpiry(hash: string): {
    state: 'verified' | 'pending' | 'unknown';
    remaining: string[];
  } {
    const entry = this.deps.tombstones.getEntry(hash);
    if (entry === undefined) return { state: 'unknown', remaining: [] };
    return verifyBackupExpiry(entry.backupsAtPurge, this.deps.backupDir, this.deps.tombstones.dir);
  }
}
