import { createHash, createHmac } from 'node:crypto';
import {
  closeSync as nodeCloseSync,
  existsSync as nodeExistsSync,
  fsyncSync as nodeFsyncSync,
  mkdirSync as nodeMkdirSync,
  openSync as nodeOpenSync,
  readFileSync as nodeReadFileSync,
  renameSync as nodeRenameSync,
  rmSync as nodeRmSync,
  writeFileSync as nodeWriteFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Logger } from './logger.js';
import { systemClock, type Clock } from './clock.js';
import { ANONYMIZED_ACTOR } from './constants.js';
import { ConfigError } from './errors.js';

/**
 * Deletion tombstones (Phase 1, Slice 5; Spec §7, Addendum A6/R2-006,
 * plan P1-12/P1-25/P1-33/P1-34, D-P1-04; Issue #12 corrective P1-R20,
 * P1-R21).
 *
 * A tombstone is the durable, owner-only record that an identifier was
 * deleted — and, while a purge is in progress, the purge's own state.
 * The file lives beside the database on the data volume, never inside
 * a backup payload and never overwritten by a restore, so it survives
 * a restore by construction. Entries carry keyed HMAC hashes, never
 * raw identifiers: the bot can prove a deletion happened without ever
 * storing (or re-introducing) the thing that was deleted.
 *
 * Why hashes only, and how re-application works without the raw
 * identifier: a restore can bring back an identifier the bot has
 * already forgotten. The bot finds it again by enumerating candidate
 * identifiers from the restored database — every value in the
 * identifier-bearing columns, plus every snowflake-shaped string in
 * the JSON/text fields — and hashing each candidate until one matches
 * a tombstone (see `src/modules/privacy/purge-service.ts`). No raw
 * identifier is ever written to this file, so the enumeration is the
 * only way back, and it only works because the verification search
 * and the enumeration cover exactly the same fields.
 *
 * Keys (D-P1-04, fail-closed): a dedicated, versioned HMAC key from
 * the environment. The current key creates tombstones; current +
 * retired keys verify them. A missing or malformed key makes the
 * purge command AND all publishing refuse — a fatal log line and a
 * /status state, never silent publishing past unverifiable
 * tombstones. Key versions are fingerprints (first 8 hex of
 * SHA-256 of the key), never the key itself, so they are safe to
 * store and log. Rotation keeps the old key for verification:
 * tombstones cannot be re-derived without the raw identifiers,
 * which are deleted. If every key is lost, publishing stays refused
 * while any entry is unverifiable — acknowledgement does NOT re-open
 * it (owner decision D-P1-55, Dec 2, 2026, superseding the Slice 5
 * behaviour where `DELETION_TOMBSTONE_KEYS_LOST=acknowledged`
 * re-opened publishing). The env var is now only a marker that the
 * owner knows the loss, visible in /status as `lost-acknowledged`;
 * publishing resumes only when the keys are recovered. If they are
 * truly unrecoverable, publishing stays refused: D-P1-55 authorized
 * fail closed, NOT a destructive reset — there is no approved
 * procedure to delete the ledger or sentinel to get publishing
 * back, and any other recovery requires a separate explicit owner
 * authorization, which has not been granted. Old entries are kept
 * but marked unverifiable, never deleted, never re-verified.
 *
 * Entry identity across rotation (P1-R20, D-P1-47): a tombstone's
 * identity is its STORED hash, not a hash recomputed under the
 * current key. Resume, re-application, and re-execution resolve an
 * existing entry by verifying the identifier against the stored
 * entries with ANY loaded key (current + retired) — never by
 * recomputing under the current key, which would strand an entry
 * created under a retired key as a second, parallel deletion that
 * never completes. An entry whose key version matches no loaded key
 * is unverifiable, and an unverifiable entry is NEVER completed on
 * the basis of "no candidate matched": a missing key is not proof
 * that nothing is left to delete.
 *
 * Durable persistence (P1-R21, D-P1-49): every write is verified by
 * reading the file back FROM DISK and validating it — the in-memory
 * cache is never the proof that a write landed. The cache mutates
 * only after a successful save + readback. Entries are fully
 * validated on read (shape, not just the envelope). A corrupt store
 * is never overwritten: writes refuse while the store is corrupt.
 * A missing ledger is distinguished from a never-established one by
 * a durable sentinel file created on the first successful write —
 * if the sentinel stands but the ledger is gone, that is loss, not
 * an empty store, and the bot fails closed.
 */

export const TOMBSTONE_FILENAME = 'deletion-tombstones.json';
/** Sentinel proving a ledger was once established (P1-R21, D-P1-48). */
export const TOMBSTONE_SENTINEL_FILENAME = 'deletion-tombstones.established';
export const RESTORE_MARKER_FILENAME = 'restore-pending.json';
export const TOMBSTONE_FILE_VERSION = 1;
/** Minimum HMAC key length (same bar as TOKEN_ENCRYPTION_KEY). */
export const MIN_TOMBSTONE_KEY_LENGTH = 32;

/** What was deleted: one person's data, or a whole guild's data. */
export type TombstoneKind = 'person' | 'guild';
/** A purge is in-progress until its verification search returns zero
 * and the entry is marked completed. `failed` means an attempt ended
 * without completing (the entry stays resumable — it is never
 * terminal). */
export type TombstoneStatus = 'in-progress' | 'completed' | 'failed';
/** Key health, for /status and the publish gate. `lost` means
 * entries exist whose key version matches no loaded key and the loss
 * has not been acknowledged; `lost-acknowledged` is the same state
 * after the owner explicitly accepted it — a marker only (D-P1-55):
 * acknowledgement records that the loss is known, it does NOT
 * re-open publishing, which stays refused while any entry is
 * unverifiable. */
export type TombstoneKeyState = 'ok' | 'missing' | 'invalid' | 'lost' | 'lost-acknowledged';
/** Tombstone-file health, for /status and the publish gate. */
export type TombstoneFileState = 'ok' | 'missing' | 'corrupt';

/** The HMAC keys, as loaded from the environment. */
export interface TombstoneKeySet {
  /** Current key (creates tombstones). Undefined when not configured. */
  current: string | undefined;
  /** Retired keys (verify old tombstones only, in order). */
  retired: string[];
  /** True when the owner explicitly acknowledged that all old keys
   * are lost (`DELETION_TOMBSTONE_KEYS_LOST=acknowledged`). A marker
   * only (D-P1-55): it records that the loss is known and is shown
   * in /status as `lost-acknowledged`; it does NOT re-open
   * publishing, which stays refused while any entry is
   * unverifiable. */
  lostAcknowledged: boolean;
}

/**
 * Load the tombstone key set from the environment. Shape problems
 * are reported as `invalid` by the store, not thrown here — the bot
 * must start degraded (publishing refused, /status state) rather
 * than crash on a key the owner can fix by restarting with a correct
 * one. Empty strings count as unset.
 */
export function loadTombstoneKeys(source: NodeJS.ProcessEnv = process.env): TombstoneKeySet {
  const current = blankToUndefined(source['DELETION_TOMBSTONE_KEY']);
  const retiredRaw = blankToUndefined(source['DELETION_TOMBSTONE_RETIRED_KEYS']);
  const retired =
    retiredRaw === undefined
      ? []
      : retiredRaw
          .split(',')
          .map((part) => part.trim())
          .filter((part) => part.length > 0);
  return {
    current,
    retired,
    lostAcknowledged: source['DELETION_TOMBSTONE_KEYS_LOST'] === 'acknowledged',
  };
}

function blankToUndefined(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  return value;
}

/** One completed step of a purge, with the rows it handled. */
export interface TombstoneStep {
  name: string;
  at: number;
  counts: Record<string, number>;
}

/** A live dashboard message that still needs manual deletion after a
 * guild purge (P1-R22, D-P1-52): persisted on the entry so a crash
 * cannot lose it, retried on resume, cleared once deleted. */
export interface ManualDeleteLocation {
  channelId: string;
  messageId: string;
}

/** One backup file recorded at purge time (P1-R23, D-P1-53): the
 * backups that could contain the identifier, for later verification
 * that they have actually aged out (been removed), not just that
 * the newest backup is recent. */
export interface BackupSnapshotEntry {
  name: string;
  mtime: number;
}

/** One tombstone entry: a deletion, and (while in-progress) the purge
 * procedure's own durable state (P1-33). No raw identifier anywhere. */
export interface TombstoneEntry {
  /** Keyed HMAC of the identifier (hex). */
  hash: string;
  kind: TombstoneKind;
  /** Fingerprint of the key that created the hash. */
  keyVersion: string;
  status: TombstoneStatus;
  steps: TombstoneStep[];
  /** Aggregate counts, by step/table (e.g. auditAnonymized). */
  counts: Record<string, number>;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  /** When the last backup that could contain the identifier ages out. */
  ageOutAt?: number;
  /** False when the predicted age-out date is not yet assured
   * (backups stalled). This is a prediction, not verified expiry:
   * see `AgeOutInfo.predictionAssured` in the purge service. */
  predictionAssured?: boolean;
  /** Last failure, when an attempt ended without completing. */
  error?: string;
  /** True when no loaded key verifies this entry's key version. */
  unverifiable?: boolean;
  /** Guild purge only: a live dashboard message still awaiting manual deletion. */
  manualDelete?: ManualDeleteLocation | undefined;
  /** Backups present when the purge completed — the files whose removal proves actual expiry. */
  backupsAtPurge?: BackupSnapshotEntry[];
}

/** On-disk shape: a version tag plus the entries. */
export interface TombstoneFile {
  version: number;
  entries: TombstoneEntry[];
}

/** Fingerprint of a key: first 8 hex of its SHA-256. Safe to store
 * and log — it proves which key was used without revealing it. */
export function keyVersionOf(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 8);
}

/** HMAC-SHA256 of `kind:identifier` under `key`, hex. The kind is
 * part of the input so a person hash can never collide with a guild
 * hash of the same identifier string. */
export function hashIdentifier(kind: TombstoneKind, identifier: string, key: string): string {
  return createHmac('sha256', key).update(`${kind}:${identifier}`, 'utf8').digest('hex');
}

/** The tombstone key is missing or unusable. Thrown when a purge is
 * attempted without a usable key, and surfaced (never swallowed) by
 * the publish gate. */
export class TombstoneKeyError extends ConfigError {
  constructor(message: string) {
    super(message);
    this.name = 'TombstoneKeyError';
  }
}

/**
 * Filesystem operations the tombstone store needs, injectable so
 * tests can simulate disk failures (P1-R21). Production uses
 * node:fs directly; the store never touches the real filesystem
 * except through this interface.
 */
export interface TombstoneFs {
  readFileSync(path: string, encoding: 'utf8'): string;
  writeFileSync(fd: number, data: string): void;
  openSync(path: string, flags: string, mode?: number): number;
  closeSync(fd: number): void;
  fsyncSync(fd: number): void;
  renameSync(oldPath: string, newPath: string): void;
  rmSync(path: string, opts?: { force?: boolean }): void;
  existsSync(path: string): boolean;
  mkdirSync(path: string, opts?: { recursive?: boolean }): void;
}

export const nodeTombstoneFs: TombstoneFs = {
  readFileSync: (path, encoding) => nodeReadFileSync(path, encoding),
  writeFileSync: (fd, data) => nodeWriteFileSync(fd, data),
  openSync: (path, flags, mode) => nodeOpenSync(path, flags, mode),
  closeSync: (fd) => nodeCloseSync(fd),
  fsyncSync: (fd) => nodeFsyncSync(fd),
  renameSync: (oldPath, newPath) => nodeRenameSync(oldPath, newPath),
  rmSync: (path, opts) => nodeRmSync(path, opts),
  existsSync: (path) => nodeExistsSync(path),
  mkdirSync: (path, opts) => nodeMkdirSync(path, opts),
};

// -- entry validation (P1-R21) -------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCounts(value: unknown): value is Record<string, number> {
  if (!isRecord(value)) return false;
  return Object.values(value).every((entry) => typeof entry === 'number');
}

function isHex(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value);
}

/**
 * A digit-string identifier as handed back by the gateway layer.
 * Deliberately looser than a snowflake: the manual-delete location
 * is only ever passed back to the gateway for a retry delete (a
 * 404 means already gone) or shown to the owner for a hand delete,
 * so it must accept whatever ID the gateway assigned — including
 * the short sequential IDs the test fake uses. Real Discord IDs
 * are snowflakes; nothing here treats the value as proof of
 * anything.
 */
function isDigitString(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,20}$/.test(value);
}

/**
 * Validate one parsed entry's full shape — not just that the file
 * parses. A malformed entry makes the whole store corrupt: a
 * half-valid ledger is worse than a refused one, because a purge
 * that trusts it could complete on entries it cannot verify.
 * Unknown extra fields are ignored (forward compatibility); every
 * known field must have the right shape.
 */
export function validateTombstoneEntry(value: unknown): TombstoneEntry | null {
  if (!isRecord(value)) return null;
  if (!isHex(value['hash'], 64)) return null;
  if (value['kind'] !== 'person' && value['kind'] !== 'guild') return null;
  if (!isHex(value['keyVersion'], 8)) return null;
  if (
    value['status'] !== 'in-progress' &&
    value['status'] !== 'completed' &&
    value['status'] !== 'failed'
  ) {
    return null;
  }
  if (!Array.isArray(value['steps'])) return null;
  for (const step of value['steps'] as unknown[]) {
    if (!isRecord(step)) return null;
    if (typeof step['name'] !== 'string') return null;
    if (typeof step['at'] !== 'number') return null;
    if (!isCounts(step['counts'])) return null;
  }
  if (!isCounts(value['counts'])) return null;
  if (typeof value['createdAt'] !== 'number' || typeof value['updatedAt'] !== 'number') {
    return null;
  }
  if (value['completedAt'] !== undefined && typeof value['completedAt'] !== 'number') return null;
  if (value['ageOutAt'] !== undefined && typeof value['ageOutAt'] !== 'number') return null;
  if (value['predictionAssured'] !== undefined && typeof value['predictionAssured'] !== 'boolean') {
    return null;
  }
  if (value['error'] !== undefined && typeof value['error'] !== 'string') return null;
  if (value['unverifiable'] !== undefined && typeof value['unverifiable'] !== 'boolean') {
    return null;
  }
  if (value['manualDelete'] !== undefined) {
    if (!isRecord(value['manualDelete'])) return null;
    const manual = value['manualDelete'];
    if (!isDigitString(manual['channelId']) || !isDigitString(manual['messageId'])) return null;
  }
  if (value['backupsAtPurge'] !== undefined) {
    if (!Array.isArray(value['backupsAtPurge'])) return null;
    for (const snapshot of value['backupsAtPurge'] as unknown[]) {
      if (!isRecord(snapshot)) return null;
      if (typeof snapshot['name'] !== 'string' || typeof snapshot['mtime'] !== 'number') {
        return null;
      }
    }
  }
  return value as unknown as TombstoneEntry;
}

/** Validate a parsed file: version tag plus every entry. */
export function validateTombstoneFile(value: unknown): TombstoneFile | null {
  if (!isRecord(value)) return null;
  if (value['version'] !== TOMBSTONE_FILE_VERSION) return null;
  if (!Array.isArray(value['entries'])) return null;
  const entries: TombstoneEntry[] = [];
  for (const raw of value['entries'] as unknown[]) {
    const entry = validateTombstoneEntry(raw);
    if (entry === null) return null;
    entries.push(entry);
  }
  return { version: TOMBSTONE_FILE_VERSION, entries };
}

/** Canonical JSON for comparison: keys sorted recursively, so a
 * readback that reorders keys still compares equal. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

/**
 * Whether a data directory holds an unfinished tombstone entry —
 * the backup/purge coordination check (P1-R23, D-P1-53). Reads the
 * file directly, without keys: the question is only whether a purge
 * is mid-flight. `unknown` covers a corrupt or unreadable file —
 * the caller must defer (fail closed), because an unreadable ledger
 * cannot prove no purge is running.
 */
export function tombstoneLedgerState(dir: string): 'none' | 'unfinished' | 'unknown' {
  let raw: string;
  try {
    raw = nodeReadFileSync(join(dir, TOMBSTONE_FILENAME), 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      // A missing file is "no ledger" only when no ledger was ever
      // established: if the sentinel stands, the ledger was lost
      // (P1-R21, D-P1-48), and a backup must not proceed on the
      // assumption that no purge is in flight.
      return nodeExistsSync(join(dir, TOMBSTONE_SENTINEL_FILENAME)) ? 'unknown' : 'none';
    }
    return 'unknown';
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 'unknown';
  }
  const file = validateTombstoneFile(parsed);
  if (file === null) return 'unknown';
  return file.entries.some((entry) => entry.status !== 'completed') ? 'unfinished' : 'none';
}

/**
 * Owner-only tombstone store on the data volume. Reads the file once
 * at construction and keeps entries in memory, writing through on
 * every mutation (atomic temp + fsync + rename, mode 0600, verified
 * by reading the file back from disk). Only this store writes the
 * file — nothing else in the bot touches it.
 *
 * Durability contract (P1-R21, D-P1-49; latch, D-P1-58): the
 * in-memory cache is a read model, never the proof of a write.
 * `writeEntry` / `updateEntry` build the next entry list, persist
 * it, verify the on-disk readback matches the intended list, and
 * only then swap the cache in. A failure before the rename leaves
 * the cache — and the file — exactly as they were. A failure after
 * the rename (readback mismatch, sentinel failure) latches the
 * store degraded: the disk state is ambiguous, so no further write
 * and no publishing happen until `attemptRecovery()` re-reads the
 * file and proves what is on disk. A corrupt store refuses every
 * write.
 */
export class TombstoneStore {
  readonly dir: string;
  readonly filePath: string;
  private readonly sentinelPath: string;
  private readonly keys: TombstoneKeySet;
  private readonly logger: Logger;
  private readonly fs: TombstoneFs;
  private entriesCache: TombstoneEntry[];
  private fileState: TombstoneFileState;
  private ledgerEstablished: boolean;
  /**
   * Degraded latch (P1-R21 follow-up, D-P1-58): once a save fails
   * ambiguously — after the rename, at directory fsync, readback,
   * or sentinel creation — the on-disk state is UNKNOWN, not
   * "unchanged", so the store stops trusting its cache. While
   * latched, every write is refused and publishing is refused,
   * until `attemptRecovery()` re-reads the file from disk and
   * confirms it matches either the intended state or the pre-save
   * state. A failure before the rename does not latch: the live
   * file was never touched, so the old state is provably intact.
   */
  private degraded = false;
  private evidenceGeneration = 0;
  private transientBoundary = -Infinity;
  private readonly clock: Clock;
  /**
   * The exact bytes the last save intended to land, while a save is
   * in flight — the reference `attemptRecovery()` compares the disk
   * against. Cleared on a verified save.
   */
  private lastIntended: string | null = null;

  constructor(opts: {
    dir: string;
    keys: TombstoneKeySet;
    logger: Logger;
    fs?: TombstoneFs;
    clock?: Clock;
  }) {
    this.clock = opts.clock ?? systemClock;
    this.dir = opts.dir;
    this.filePath = join(opts.dir, TOMBSTONE_FILENAME);
    this.sentinelPath = join(opts.dir, TOMBSTONE_SENTINEL_FILENAME);
    this.keys = opts.keys;
    this.logger = opts.logger;
    this.fs = opts.fs ?? nodeTombstoneFs;
    this.fs.mkdirSync(opts.dir, { recursive: true });
    const loaded = this.readFile();
    this.entriesCache = loaded.entries;
    this.fileState = loaded.state;
    this.ledgerEstablished = loaded.established;
    if (this.fileState === 'corrupt') {
      this.logger.fatal(
        { file: TOMBSTONE_FILENAME },
        'deletion tombstone file is corrupt or lost; publishing and purge refused until it is repaired',
      );
    }
    // Sentinel migration (P1-R21 follow-up, D-P1-58): a ledger that
    // predates the sentinel must get one once its file is verified
    // on load — otherwise a later loss of the file would read as
    // "no ledger ever existed". A failed migration latches the
    // store degraded rather than running without the sentinel.
    if (this.fileState === 'ok' && !this.fs.existsSync(this.sentinelPath)) {
      try {
        this.ensureSentinel();
        this.ledgerEstablished = true;
      } catch (error) {
        this.latchDegraded(
          'tombstone sentinel migration failed on load; the ledger is verified but its establishment marker could not be written',
          error,
        );
      }
    }
  }

  /** Key health (see `TombstoneKeyState`). Recomputed from the loaded
   * keys and the cached entries, so rotation and acknowledgement are
   * visible without a restart only when the store is rebuilt — the
   * store is built once at startup, and keys change only on restart. */
  keyState(): TombstoneKeyState {
    if (this.keys.current === undefined) return 'missing';
    if (
      this.keys.current.length < MIN_TOMBSTONE_KEY_LENGTH ||
      this.keys.retired.some((key) => key.length < MIN_TOMBSTONE_KEY_LENGTH)
    ) {
      return 'invalid';
    }
    const knownVersions = new Set([
      keyVersionOf(this.keys.current),
      ...this.keys.retired.map((key) => keyVersionOf(key)),
    ]);
    const unverifiable = this.entriesCache.some((entry) => !knownVersions.has(entry.keyVersion));
    if (!unverifiable) return 'ok';
    return this.keys.lostAcknowledged ? 'lost-acknowledged' : 'lost';
  }

  /** File health: `missing` until the first tombstone is written. */
  tombstoneFileState(): TombstoneFileState {
    return this.fileState;
  }

  /** Whether the store is latched degraded after an ambiguous
   * persistence failure (P1-R21 follow-up, D-P1-58). While degraded,
   * writes and publishing are refused until `attemptRecovery()`
   * verifies the disk. */
  isDegraded(): boolean {
    return this.degraded;
  }

  /** Whether a ledger was ever established (a tombstone was written
   * at least once). A missing file while this is true means the
   * ledger was lost, not that no deletions ever happened. */
  isLedgerEstablished(): boolean {
    return this.ledgerEstablished;
  }

  /**
   * Verified recovery from a degraded latch (P1-R21 follow-up,
   * D-P1-58): re-read the ledger from disk and validate it. The
   * recovery succeeds only when the disk matches either the state
   * the failed save intended to land (`lastIntended` — the write
   * did land, only the verification failed) or the in-memory cache
   * (the write did not land — the pre-save state is intact). Any
   * third state is unprovable, so the latch stays and the method
   * returns false. A `missing` disk is a valid pre-save state only
   * when the cache is also empty — a first write that never
   * landed; a missing file against a non-empty cache is a loss,
   * never a recovery. On success the cache is adopted from disk,
   * the sentinel is ensured when a ledger exists — which retries
   * the strict directory fsync (Issue #12 follow-up, R21), so a
   * latch caused by a failed directory fsync clears only once the
   * fsync is proven to work — and the latch clears. Never throws
   * for a merely unreadable file — that is a failed recovery, not a
   * crash.
   */
  attemptRecovery(): boolean {
    const onDisk = this.readFile();
    if (onDisk.state === 'corrupt') {
      this.logger.error(
        { file: TOMBSTONE_FILENAME, state: onDisk.state },
        'tombstone recovery failed: the ledger on disk is not a valid verified file; staying degraded',
      );
      return false;
    }
    const diskJson = stableStringify({ version: TOMBSTONE_FILE_VERSION, entries: onDisk.entries });
    const cacheJson = stableStringify({
      version: TOMBSTONE_FILE_VERSION,
      entries: this.entriesCache,
    });
    const matchesIntended = this.lastIntended !== null && diskJson === this.lastIntended;
    const matchesCache = diskJson === cacheJson;
    if (!matchesIntended && !matchesCache) {
      this.logger.error(
        { file: TOMBSTONE_FILENAME },
        'tombstone recovery failed: the ledger on disk matches neither the intended write nor the pre-save state; staying degraded',
      );
      return false;
    }
    if (onDisk.state === 'missing' && this.entriesCache.length > 0) {
      this.logger.error(
        { file: TOMBSTONE_FILENAME },
        'tombstone recovery failed: the ledger file is missing while the cache holds entries; staying degraded',
      );
      return false;
    }
    if (onDisk.state === 'ok') {
      try {
        this.ensureSentinel();
      } catch (error) {
        this.logger.error(
          { error: error instanceof Error ? error.message : 'unknown error' },
          'tombstone recovery failed: the sentinel could not be written; staying degraded',
        );
        return false;
      }
    }
    this.evidenceGeneration += 1;
    this.transientBoundary = this.clock.now();
    this.entriesCache = onDisk.entries;
    this.fileState = onDisk.state;
    this.ledgerEstablished = onDisk.established;
    this.lastIntended = null;
    this.degraded = false;
    this.logger.info(
      { file: TOMBSTONE_FILENAME, recoveredTo: matchesIntended ? 'intended' : 'pre-save' },
      'tombstone store recovered from degraded state; publishing re-enabled',
    );
    return true;
  }

  /** Latch the store degraded: log fatally and refuse writes and
   * publishing until verified recovery. The latch is in-memory —
   * a restart re-reads the file and adopts it when it is valid,
   * which is itself a verified recovery. */
  private latchDegraded(message: string, cause?: unknown): void {
    this.degraded = true;
    this.logger.fatal(
      { file: TOMBSTONE_FILENAME, error: cause instanceof Error ? cause.message : undefined },
      message,
    );
  }

  /**
   * Create the establishment sentinel if it is missing, verify it,
   * and fsync the DIRECTORY strictly afterwards — on EVERY call,
   * even when the file already exists. The sentinel's durability
   * is the directory entry, not just the file bytes (P1-R21
   * follow-up, D-P1-58) — a file fsync alone does not prove the
   * name survives a crash. A prior creation whose directory fsync
   * failed may have left the file present but not durable, so
   * returning early on "exists" would leave that unproven forever:
   * the directory fsync is retried here, and recovery
   * (`attemptRecovery()`) retries it before clearing the latch by
   * calling this method. A sentinel that exists but is unreadable
   * or malformed is rewritten, not trusted — a torn write is not
   * proof of establishment. Throws when the sentinel cannot be
   * created, verified, or durably recorded; callers latch degraded
   * on that.
   */
  private ensureSentinel(): void {
    let valid = false;
    try {
      const parsed: unknown = JSON.parse(this.fs.readFileSync(this.sentinelPath, 'utf8'));
      valid = isRecord(parsed) && parsed.version === 1;
    } catch {
      valid = false;
    }
    if (!valid) {
      const fd = this.fs.openSync(this.sentinelPath, 'w', 0o600);
      try {
        this.fs.writeFileSync(fd, JSON.stringify({ version: 1, createdAt: Date.now() }));
        this.fs.fsyncSync(fd);
      } finally {
        this.fs.closeSync(fd);
      }
    }
    this.fsyncDir();
  }

  /**
   * Fsync the data directory so a rename or a new file name is
   * durable. Throws on failure. The rename gives ATOMICITY only —
   * the new file appears whole or not at all — while only a
   * successful fsync gives DURABILITY, i.e. proof the rename
   * survives a crash. The two must not be conflated: a tombstone
   * must be durable BEFORE the database mutation that deletes rows,
   * so a directory-fsync failure is a durability failure, never
   * best-effort — callers must latch degraded on it (see `save()`).
   */
  private fsyncDir(): void {
    const dirFd = this.fs.openSync(this.dir, 'r');
    try {
      this.fs.fsyncSync(dirFd);
    } finally {
      this.fs.closeSync(dirFd);
    }
  }

  /** Whether publishing may proceed for this guild: a usable key,
   * a readable tombstone file, no unverifiable entries, no restore
   * marker standing, and no unfinished purge (in-progress OR failed
   * — a failed purge may have left data behind, so publishing stays
   * refused until the owner re-runs the purge or restarts and the
   * resume completes it). A latched-degraded store also refuses
   * (P1-R21 follow-up, D-P1-58): an unverified ledger cannot prove
   * what was deleted. Acknowledgement does NOT satisfy the key
   * requirement (D-P1-55): `lost-acknowledged` still refuses, so a
   * lost key can never be waved through — publishing resumes only
   * when the keys are recovered. This is the gate the dispatcher
   * checks at cycle entry and the lifecycle checks immediately
   * before every Discord publish — never silent publishing past
   * unverifiable tombstones. */
  canPublish(): boolean {
    if (this.degraded) return false;
    const keyState = this.keyState();
    if (keyState !== 'ok') return false;
    if (this.fileState === 'corrupt') return false;
    if (this.restoreMarkerPresent()) return false;
    return !this.entriesCache.some((entry) => entry.status !== 'completed');
  }

  /** True only when a readable ledger proves a standing restore or purge gate. */
  hasKnownPublicationGate(): boolean {
    if (
      this.degraded ||
      this.keyState() !== 'ok' ||
      this.fileState === 'corrupt' ||
      !this.ledgerEstablished
    )
      return false;
    const disk = this.readFile();
    if (
      disk.state !== 'ok' ||
      !disk.established ||
      !this.fs.existsSync(this.sentinelPath) ||
      stableStringify(disk.entries) !== stableStringify(this.entriesCache)
    )
      return false;
    const marker = this.readRestoreMarker();
    const knownRestore =
      this.restoreMarkerPresent() &&
      marker !== null &&
      typeof marker['backup'] === 'string' &&
      typeof marker['restoredAt'] === 'string';
    return knownRestore || this.entriesCache.some((entry) => entry.status !== 'completed');
  }

  /** Compute the tombstone hash for an identifier under the current
   * key. Throws `TombstoneKeyError` when no usable current key is
   * configured — the purge command fails closed, never with a hash
   * it cannot later verify. */
  computeHash(kind: TombstoneKind, identifier: string): { hash: string; keyVersion: string } {
    const state = this.keyState();
    if (this.keys.current === undefined || state === 'missing') {
      throw new TombstoneKeyError(
        'Deletion is unavailable: no tombstone key is configured (DELETION_TOMBSTONE_KEY).',
      );
    }
    if (state === 'invalid' || this.keys.current.length < MIN_TOMBSTONE_KEY_LENGTH) {
      throw new TombstoneKeyError(
        'Deletion is unavailable: the configured tombstone key is invalid.',
      );
    }
    const keyVersion = keyVersionOf(this.keys.current);
    return { hash: hashIdentifier(kind, identifier, this.keys.current), keyVersion };
  }

  /** Verify that an entry's hash could have been produced by one of
   * the loaded keys for the given identifier. Used by the restore
   * re-application enumeration, which hashes candidates until one
   * matches. Returns false when no loaded key matches — the entry
   * is unverifiable, never silently trusted. */
  verifyCandidate(kind: TombstoneKind, identifier: string, entry: TombstoneEntry): boolean {
    const keys = [
      ...(this.keys.current === undefined ? [] : [this.keys.current]),
      ...this.keys.retired,
    ];
    return keys.some(
      (key) =>
        keyVersionOf(key) === entry.keyVersion &&
        hashIdentifier(kind, identifier, key) === entry.hash,
    );
  }

  /** True when some loaded key (current or retired) could have
   * produced this entry's hash — i.e. the entry's key is still
   * available for verification. An unverifiable entry must never
   * be completed on the basis of "no candidate matched" (P1-R20):
   * a missing key is not proof that nothing is left to delete. */
  isVerifiable(entry: TombstoneEntry): boolean {
    const knownVersions = new Set([
      ...(this.keys.current === undefined ? [] : [keyVersionOf(this.keys.current)]),
      ...this.keys.retired.map((key) => keyVersionOf(key)),
    ]);
    return knownVersions.has(entry.keyVersion);
  }

  /**
   * Find the stored entry for an identifier, verifying against ALL
   * loaded keys (current + retired) — the entry's identity is its
   * stored hash, never a hash recomputed under the current key
   * (P1-R20, D-P1-47). A purge created under a retired key is found
   * here and resumed under its original hash; recomputing would
   * strand it as a second, parallel entry that never completes.
   * Returns undefined when no stored entry verifies for the
   * identifier — which is also the answer when the entry's key is
   * gone: callers must treat that as "cannot establish identity",
   * not "no entry exists" (see `hasUnverifiableUnfinished`).
   */
  findEntryForIdentifier(kind: TombstoneKind, identifier: string): TombstoneEntry | undefined {
    return this.listEntries().find(
      (entry) => entry.kind === kind && this.verifyCandidate(kind, identifier, entry),
    );
  }

  /** Unfinished entries whose key version matches no loaded key.
   * While any exist, no new purge may start: a parallel entry for
   * the same identifier would orphan the unverifiable one (P1-R20).
   * The purge service refuses with a `TombstoneKeyError` in that
   * state; the owner restores the retired key or acknowledges the
   * loss explicitly (never implicitly, never automatically). */
  hasUnverifiableUnfinished(): boolean {
    return this.entriesCache.some(
      (entry) => entry.status !== 'completed' && !this.isVerifiable(entry),
    );
  }

  /** All entries (a copy — callers must use `writeEntry` /
   * `updateEntry` to mutate). */
  listEntries(): TombstoneEntry[] {
    return this.entriesCache.map((entry) => ({
      ...entry,
      steps: entry.steps.map((step) => ({ ...step, counts: { ...step.counts } })),
      counts: { ...entry.counts },
      ...(entry.manualDelete === undefined ? {} : { manualDelete: { ...entry.manualDelete } }),
      ...(entry.backupsAtPurge === undefined
        ? {}
        : { backupsAtPurge: entry.backupsAtPurge.map((snapshot) => ({ ...snapshot })) }),
    }));
  }

  /** One entry by hash, or undefined. */
  getEntry(hash: string): TombstoneEntry | undefined {
    return this.listEntries().find((entry) => entry.hash === hash);
  }

  /** Changes before supported privacy transitions can discard in-memory Twitch evidence. */
  get privacyGeneration(): number {
    return this.evidenceGeneration;
  }

  /**
   * Last recorded privacy boundary. Purge completion survives restart in the
   * ledger. Restore and ledger recovery record their local completion time.
   * A null boundary indicates ambiguous completion evidence. Phase 1 still
   * reads the legacy ledger and enforces its existing publishing gate.
   */
  get privacyBoundary(): number | null {
    let boundary = this.transientBoundary;
    for (const entry of this.entriesCache) {
      if (entry.status !== 'completed') continue;
      const at = entry.completedAt;
      if (at === undefined || !Number.isSafeInteger(at) || at < 0) return null;
      boundary = Math.max(boundary, at);
    }
    return boundary;
  }

  /** Apply the person purge's literal identifier rule to incoming provider text. */
  scrubProviderText(value: string): string {
    if (!this.canPublish()) throw new TombstoneKeyError('Provider metadata is blocked');
    const hashes = new Set(
      this.entriesCache.filter((entry) => entry.kind === 'person').map((entry) => entry.hash),
    );
    if (hashes.size === 0) return value;
    const keys = [this.keys.current, ...this.keys.retired].filter((key) => key !== undefined);
    const checked = new Map<string, boolean>();
    return value.replace(/[0-9]{16,}/g, (digits) => {
      for (let start = 0; start + 16 <= digits.length; start += 1) {
        for (let length = 16; length <= 20 && start + length <= digits.length; length += 1) {
          const candidate = digits.slice(start, start + length);
          const matches =
            checked.get(candidate) ??
            keys.some((key) => hashes.has(hashIdentifier('person', candidate, key)));
          if (matches) return ANONYMIZED_ACTOR;
          checked.set(candidate, false);
        }
      }
      return digits;
    });
  }

  /** Entries not yet completed (in-progress or failed) — the purges
   * to resume on startup and before dispatch. A `failed` entry is
   * resumable: its attempt ended without completing, and re-running
   * the purge (or the startup resume) picks up where it stopped. */
  listUnfinished(): TombstoneEntry[] {
    return this.listEntries().filter((entry) => entry.status !== 'completed');
  }

  /** How many purges are unfinished, for /status. */
  countUnfinished(): number {
    return this.entriesCache.filter((entry) => entry.status !== 'completed').length;
  }

  /**
   * Append a new entry and persist it. The entry is written (and
   * verified by reading the file back FROM DISK) BEFORE any row is
   * purged — a purge that crashes after this point is resumable
   * from the entry itself (P1-33). Throws when an entry with the
   * same hash already exists (callers resume the existing entry
   * instead) and when the store is corrupt (a corrupt store is
   * never overwritten — fail closed). The cache mutates only after
   * the disk write + readback succeed.
   */
  writeEntry(entry: TombstoneEntry): void {
    this.assertWritable();
    if (validateTombstoneEntry(entry) === null) {
      throw new ConfigError('Refusing to write a malformed tombstone entry.');
    }
    if (this.entriesCache.some((existing) => existing.hash === entry.hash)) {
      throw new ConfigError('A tombstone entry with this hash already exists.');
    }
    const next = [...this.entriesCache, { ...entry }];
    this.evidenceGeneration += 1;
    this.save(next);
    this.entriesCache = JSON.parse(JSON.stringify(next)) as TombstoneEntry[];
    this.fileState = 'ok';
    this.ledgerEstablished = true;
  }

  /**
   * Merge a patch into an entry (status, steps, counts, completion)
   * and persist it. Steps are appended, never rewritten — the entry
   * is the audit trail of the purge itself. Refuses when the store
   * is corrupt; the cache mutates only after the disk write +
   * readback succeed.
   */
  updateEntry(
    hash: string,
    patch: Partial<Omit<TombstoneEntry, 'backupsAtPurge'>> & {
      backupsAtPurge?: TombstoneEntry['backupsAtPurge'] | undefined;
    },
  ): void {
    this.assertWritable();
    const index = this.entriesCache.findIndex((entry) => entry.hash === hash);
    if (index === -1) {
      throw new ConfigError('No tombstone entry with this hash exists.');
    }
    const existing = this.entriesCache[index];
    if (existing === undefined) throw new ConfigError('No tombstone entry with this hash exists.');
    const hasBackupPatch = Object.prototype.hasOwnProperty.call(patch, 'backupsAtPurge');
    const { backupsAtPurge, ...entryPatch } = patch;
    const updated: TombstoneEntry = {
      ...existing,
      ...entryPatch,
      ...(hasBackupPatch && backupsAtPurge !== undefined ? { backupsAtPurge } : {}),
      steps: patch.steps !== undefined ? [...existing.steps, ...patch.steps] : existing.steps,
      counts: { ...existing.counts, ...(patch.counts ?? {}) },
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    if (hasBackupPatch && backupsAtPurge === undefined) delete updated.backupsAtPurge;
    if (validateTombstoneEntry(updated) === null) {
      throw new ConfigError('Refusing to write a malformed tombstone entry.');
    }
    const next = [
      ...this.entriesCache.slice(0, index),
      updated,
      ...this.entriesCache.slice(index + 1),
    ];
    this.evidenceGeneration += 1;
    this.save(next);
    this.entriesCache = JSON.parse(JSON.stringify(next)) as TombstoneEntry[];
    this.fileState = 'ok';
  }

  /** A corrupt or degraded store refuses every write (P1-R21):
   * overwriting it could destroy the only record of deletions
   * that already happened, and a degraded store cannot prove what
   * is on disk. Repair is an operator action + restart, or a
   * verified `attemptRecovery()`. */
  private assertWritable(): void {
    if (this.fileState === 'corrupt') {
      throw new ConfigError(
        'The deletion tombstone file is corrupt or lost; refusing to overwrite it.',
      );
    }
    if (this.degraded) {
      throw new ConfigError(
        'The deletion tombstone store is latched degraded after an unverified write; refusing to write until the ledger is verified (restart, or verified recovery).',
      );
    }
  }

  /** Mark entries whose key version matches no loaded key as
   * unverifiable (for /status and the publish gate). Computed on
   * read; the flag is derived, not stored — the file never carries
   * a claim the keys cannot back. */
  listUnverifiable(): TombstoneEntry[] {
    const knownVersions = new Set([
      ...(this.keys.current === undefined ? [] : [keyVersionOf(this.keys.current)]),
      ...this.keys.retired.map((key) => keyVersionOf(key)),
    ]);
    return this.listEntries().filter((entry) => !knownVersions.has(entry.keyVersion));
  }

  /** Whether the restore marker stands (see `restoreMarkerPresent`). */
  restoreMarkerPresent(): boolean {
    return this.fs.existsSync(join(this.dir, RESTORE_MARKER_FILENAME));
  }

  /** Read the restore marker's content, or null when absent/corrupt.
   * Non-sensitive: the operator's note of which backup was restored. */
  readRestoreMarker(): Record<string, unknown> | null {
    const path = join(this.dir, RESTORE_MARKER_FILENAME);
    try {
      const parsed: unknown = JSON.parse(this.fs.readFileSync(path, 'utf8'));
      if (typeof parsed !== 'object' || parsed === null) return null;
      return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  /** Clear the restore marker — only after tombstones were
   * successfully re-applied (P1-25). Clearing it early would let
   * publishing resume over unrestored data. */
  clearRestoreMarker(): void {
    this.evidenceGeneration += 1;
    this.fs.rmSync(join(this.dir, RESTORE_MARKER_FILENAME), { force: true });
    this.transientBoundary = this.clock.now();
  }

  /**
   * Read the file. A missing file is an empty store ONLY when no
   * ledger was ever established (no sentinel): if the sentinel
   * stands but the file is gone, the ledger was lost — that is
   * corruption, not emptiness (P1-R21, D-P1-48). A file that exists
   * but fails full entry validation is corrupt, never silently
   * treated as empty — an empty store would claim no deletions ever
   * happened.
   */
  private readFile(): {
    entries: TombstoneEntry[];
    state: TombstoneFileState;
    established: boolean;
  } {
    let raw: string;
    try {
      raw = this.fs.readFileSync(this.filePath, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        // Missing file: established only if the sentinel stands.
        const established = this.fs.existsSync(this.sentinelPath);
        return { entries: [], state: established ? 'corrupt' : 'missing', established };
      }
      return { entries: [], state: 'corrupt', established: true };
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      const file = validateTombstoneFile(parsed);
      if (file === null) return { entries: [], state: 'corrupt', established: true };
      return { entries: file.entries, state: 'ok', established: true };
    } catch {
      return { entries: [], state: 'corrupt', established: true };
    }
  }

  /**
   * Persist the given entry list atomically and verify it from disk
   * (P1-R21, D-P1-49; latch, D-P1-58): write a temp file in the
   * same directory, fsync it, rename over the live file, fsync the
   * directory entry, then read the live file back from disk,
   * validate it, and compare it with what was intended. A mismatch
   * or any failure throws — the caller keeps its old cache, so a
   * failed save changes nothing in memory and nothing the bot will
   * act on. The sentinel is created after the first verified write,
   * so a later missing file is provably a loss.
   *
   * Failure semantics, and why they differ by step (P1-R21
   * follow-up): a failure BEFORE the rename leaves the live file
   * untouched, so the error may honestly say the previous ledger
   * is unchanged and the store does NOT latch. A failure AT the
   * directory fsync, readback, or sentinel creation happens AFTER
   * the rename — the disk may hold the new state, the old state,
   * or neither — so the error must NOT claim the ledger is
   * unchanged: the store latches degraded, refuses further writes
   * and publishing, and waits for `attemptRecovery()` to establish
   * what is on disk. The rename gives atomicity; only the
   * directory fsync gives durability, and the tombstone must be
   * durable before the database mutation that deletes rows — so
   * the directory fsync is strict, never best-effort (Issue #12
   * follow-up, R21).
   */
  private save(nextEntries: TombstoneEntry[]): void {
    const tmpPath = `${this.filePath}.tmp-${process.pid}`;
    // Normalize through a JSON round-trip first: a cleared optional
    // field (e.g. manualDelete set to undefined) must not survive as
    // a key in memory while vanishing from the file — otherwise the
    // readback comparison below would see a difference that is not
    // one. The file is the canonical form; the cache follows it.
    const payload: TombstoneFile = JSON.parse(
      JSON.stringify({ version: TOMBSTONE_FILE_VERSION, entries: nextEntries }),
    ) as TombstoneFile;
    const intended = stableStringify(payload);
    this.lastIntended = intended;
    try {
      const fd = this.fs.openSync(tmpPath, 'w', 0o600);
      try {
        this.fs.writeFileSync(fd, JSON.stringify(payload, null, 2));
        this.fs.fsyncSync(fd);
      } finally {
        this.fs.closeSync(fd);
      }
      this.fs.renameSync(tmpPath, this.filePath);
    } catch (error) {
      // Before the rename: the live file was never touched, so the
      // previous ledger IS unchanged and no latch is needed.
      this.lastIntended = null;
      try {
        this.fs.rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort cleanup; the save error below is the signal.
      }
      throw new ConfigError(
        `Tombstone write failed; the previous ledger is unchanged: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
    // Post-rename directory fsync is STRICT: the rename alone only
    // proves the new file appears atomically, not that it survives
    // a crash. A failure here is ambiguous — the disk may hold the
    // new state or the old one — so latch degraded exactly as a
    // readback failure would, and do NOT clear `lastIntended`:
    // recovery needs it to tell the two states apart.
    try {
      this.fsyncDir();
    } catch (error) {
      this.latchDegraded(
        'Tombstone directory fsync failed after rename; the on-disk ledger state is unknown. The store is latched degraded and publishing is refused until the ledger is verified.',
        error,
      );
      throw new ConfigError(
        'Tombstone directory fsync failed after rename; the on-disk ledger state is unknown. The store is latched degraded and publishing is refused until the ledger is verified.',
      );
    }
    // Verify from disk: the proof a write landed is the file, not
    // the cache. Re-read, validate, and compare with what was
    // intended — a torn or foreign write must not pass silently.
    let readBack: TombstoneFile | null;
    try {
      const raw = this.fs.readFileSync(this.filePath, 'utf8');
      readBack = validateTombstoneFile(JSON.parse(raw));
    } catch {
      readBack = null;
    }
    if (readBack === null || stableStringify(readBack) !== intended) {
      // AFTER the rename: the disk state is ambiguous, not
      // "unchanged". Latch degraded — do not let the bot publish
      // or write again on a cache it cannot prove matches disk.
      this.latchDegraded(
        'Tombstone write could not be verified from disk; the on-disk ledger state is unknown. The store is latched degraded and publishing is refused until the ledger is verified.',
      );
      throw new ConfigError(
        'Tombstone write could not be verified from disk; the on-disk ledger state is unknown. The store is latched degraded and publishing is refused until the ledger is verified.',
      );
    }
    // The ledger is now established: record the sentinel so a later
    // missing file is recognised as loss, not emptiness. The
    // sentinel write is part of the save — if it fails, the save
    // fails, because establishment without a sentinel is a lie.
    // A sentinel failure is also AFTER the rename, so it latches
    // degraded for the same reason as a readback failure.
    try {
      this.ensureSentinel();
    } catch (error) {
      this.latchDegraded(
        'Tombstone sentinel could not be written after a verified ledger write; the on-disk establishment state is unknown. The store is latched degraded and publishing is refused until the ledger is verified.',
        error,
      );
      throw new ConfigError(
        'Tombstone sentinel could not be written after a verified ledger write; the store is latched degraded and publishing is refused until the ledger is verified.',
      );
    }
    this.lastIntended = null;
  }
}
