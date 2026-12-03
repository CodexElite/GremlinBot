import { createHash, createHmac } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Logger } from './logger.js';
import { ConfigError } from './errors.js';

/**
 * Deletion tombstones (Phase 1, Slice 5; Spec §7, Addendum A6/R2-006,
 * plan P1-12/P1-25/P1-33/P1-34, D-P1-04).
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
 * until the owner explicitly acknowledges the loss (see
 * `DELETION_TOMBSTONE_KEYS_LOST`); old entries are then kept but
 * marked unverifiable, never deleted, never re-verified.
 */

export const TOMBSTONE_FILENAME = 'deletion-tombstones.json';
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
 * after the owner explicitly accepted it. */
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
   * are lost (`DELETION_TOMBSTONE_KEYS_LOST=acknowledged`). */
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
  /** False when the age-out date is not yet assured (backups stalled). */
  ageOutAssured?: boolean;
  /** Last failure, when an attempt ended without completing. */
  error?: string;
  /** True when no loaded key verifies this entry's key version. */
  unverifiable?: boolean;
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
 * Owner-only tombstone store on the data volume. Reads the file once
 * at construction and keeps entries in memory, writing through on
 * every mutation (atomic temp + fsync + rename, mode 0600). Only
 * this store writes the file — nothing else in the bot touches it.
 */
export class TombstoneStore {
  readonly dir: string;
  readonly filePath: string;
  private readonly keys: TombstoneKeySet;
  private readonly logger: Logger;
  private entriesCache: TombstoneEntry[];
  private fileState: TombstoneFileState;

  constructor(opts: { dir: string; keys: TombstoneKeySet; logger: Logger }) {
    this.dir = opts.dir;
    this.filePath = join(opts.dir, TOMBSTONE_FILENAME);
    this.keys = opts.keys;
    this.logger = opts.logger;
    mkdirSync(opts.dir, { recursive: true });
    const loaded = this.readFile();
    this.entriesCache = loaded.entries;
    this.fileState = loaded.state;
    if (this.fileState === 'corrupt') {
      this.logger.fatal(
        { file: TOMBSTONE_FILENAME },
        'deletion tombstone file is corrupt; publishing and purge refused until it is repaired',
      );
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

  /** Whether publishing may proceed for this guild: a usable key,
   * a readable tombstone file, no unverifiable entries unless the
   * loss was acknowledged, no restore marker standing, and no
   * unfinished purge (in-progress OR failed — a failed purge may
   * have left data behind, so publishing stays refused until the
   * owner re-runs the purge or restarts and the resume completes
   * it). This is the gate the dispatcher checks at cycle entry and
   * the lifecycle checks immediately before every Discord publish
   * — never silent publishing past unverifiable tombstones. */
  canPublish(): boolean {
    const keyState = this.keyState();
    if (keyState !== 'ok' && keyState !== 'lost-acknowledged') return false;
    if (this.fileState === 'corrupt') return false;
    if (this.restoreMarkerPresent()) return false;
    return !this.entriesCache.some((entry) => entry.status !== 'completed');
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

  /** All entries (a copy — callers must use `writeEntry` /
   * `updateEntry` to mutate). */
  listEntries(): TombstoneEntry[] {
    return this.entriesCache.map((entry) => ({
      ...entry,
      steps: entry.steps.map((step) => ({ ...step, counts: { ...step.counts } })),
      counts: { ...entry.counts },
    }));
  }

  /** One entry by hash, or undefined. */
  getEntry(hash: string): TombstoneEntry | undefined {
    return this.listEntries().find((entry) => entry.hash === hash);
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
   * re-read for verification) BEFORE any row is purged — a purge
   * that crashes after this point is resumable from the entry
   * itself (P1-33). Throws when an entry with the same hash already
   * exists: callers resume the existing entry instead.
   */
  writeEntry(entry: TombstoneEntry): void {
    if (this.entriesCache.some((existing) => existing.hash === entry.hash)) {
      throw new ConfigError('A tombstone entry with this hash already exists.');
    }
    this.entriesCache = [...this.entriesCache, { ...entry }];
    this.save();
    const reread = this.getEntry(entry.hash);
    if (reread === undefined || reread.hash !== entry.hash) {
      throw new ConfigError('Tombstone entry could not be verified after writing.');
    }
  }

  /**
   * Merge a patch into an entry (status, steps, counts, completion)
   * and persist it. Steps are appended, never rewritten — the entry
   * is the audit trail of the purge itself.
   */
  updateEntry(hash: string, patch: Partial<TombstoneEntry>): void {
    const index = this.entriesCache.findIndex((entry) => entry.hash === hash);
    if (index === -1) {
      throw new ConfigError('No tombstone entry with this hash exists.');
    }
    const existing = this.entriesCache[index];
    if (existing === undefined) throw new ConfigError('No tombstone entry with this hash exists.');
    const updated: TombstoneEntry = {
      ...existing,
      ...patch,
      steps: patch.steps !== undefined ? [...existing.steps, ...patch.steps] : existing.steps,
      counts: { ...existing.counts, ...(patch.counts ?? {}) },
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    this.entriesCache = [
      ...this.entriesCache.slice(0, index),
      updated,
      ...this.entriesCache.slice(index + 1),
    ];
    this.save();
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
    return existsSync(join(this.dir, RESTORE_MARKER_FILENAME));
  }

  /** Read the restore marker's content, or null when absent/corrupt.
   * Non-sensitive: the operator's note of which backup was restored. */
  readRestoreMarker(): Record<string, unknown> | null {
    const path = join(this.dir, RESTORE_MARKER_FILENAME);
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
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
    rmSync(join(this.dir, RESTORE_MARKER_FILENAME), { force: true });
  }

  /** Read the file. A missing file is an empty store; a corrupt
   * file is reported (never silently treated as empty — an empty
   * store would claim no deletions ever happened). */
  private readFile(): { entries: TombstoneEntry[]; state: TombstoneFileState } {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { entries: [], state: 'missing' };
      return { entries: [], state: 'corrupt' };
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        (parsed as TombstoneFile).version !== TOMBSTONE_FILE_VERSION ||
        !Array.isArray((parsed as TombstoneFile).entries)
      ) {
        return { entries: [], state: 'corrupt' };
      }
      return { entries: (parsed as TombstoneFile).entries, state: 'ok' };
    } catch {
      return { entries: [], state: 'corrupt' };
    }
  }

  /**
   * Persist the cached entries atomically: write a temp file in the
   * same directory, fsync it, rename over the live file, and fsync
   * the directory entry. A crash mid-write leaves either the old
   * file or the new one — never a torn half. Mode 0600: tombstones
   * are owner-only (the hashes are not secrets, but the file is a
   * deletion record and has no business being world-readable).
   */
  private save(): void {
    const tmpPath = `${this.filePath}.tmp-${process.pid}`;
    const payload: TombstoneFile = { version: TOMBSTONE_FILE_VERSION, entries: this.entriesCache };
    const fd = openSync(tmpPath, 'w', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(payload, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, this.filePath);
    try {
      const dirFd = openSync(this.dir, 'r');
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    } catch {
      // Directory fsync is best effort (some filesystems refuse it);
      // the file fsync + rename already gives the atomicity.
    }
    this.fileState = 'ok';
  }
}
