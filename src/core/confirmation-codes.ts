import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { ConfigError } from './errors.js';
import { nodeTombstoneFs, type TombstoneFs, type TombstoneKind } from './tombstones.js';

/**
 * Single-use, time-bounded purge confirmation codes (Phase 1, Slice 5
 * corrective, Issue #12 P1-R24, D-P1-46).
 *
 * The Slice 5 design derived the confirmation code from the tombstone
 * hash (first 8 hex) — a permanent code, never expiring, that anyone
 * who had ever seen a preview could replay forever. That was never
 * approved: the preview requirement is "preview first, with
 * per-table counts + a code", not "a permanent code". So codes are
 * now:
 *
 * - Random: 8 hex characters from `crypto.randomBytes`, not derived
 *   from the hash — seeing one preview's code says nothing about any
 *   other purge, and the hash stays the receipt, not the credential.
 * - Single-use: a code is consumed atomically when it executes a
 *   purge; a second execution with the same code is refused.
 * - Time-bounded: 15 minutes from issue. Long enough to read a
 *   preview and re-run the command; short enough that a code found
 *   later (a screenshot, a scrollback) is dead.
 * - Durably stored: one small owner-only JSON file beside the
 *   database (`purge-confirmations.json`, mode 0600, atomic temp +
 *   fsync + rename). A restart does not resurrect a used or expired
 *   code, and a re-preview invalidates the previous code for that
 *   target (one active code per tombstone hash).
 *
 * The owner tier is still the authentication — the code is a typo
 * guard and a proof the owner saw the preview, not a secret. The
 * store is deliberately separate from the tombstone file: a
 * confirmation is transient procedure state, not a deletion record,
 * and it must never be confused with one.
 */

/** Confirmation codes live this long after issue (15 minutes). */
export const CONFIRM_CODE_TTL_MS = 15 * 60 * 1000;
export const CONFIRMATIONS_FILENAME = 'purge-confirmations.json';

/** One issued code: bound to a tombstone hash, single-use, expiring. */
export interface ConfirmationRecord {
  hash: string;
  kind: TombstoneKind;
  code: string;
  issuedAt: number;
  expiresAt: number;
  usedAt?: number;
}

interface ConfirmationFile {
  version: 1;
  records: ConfirmationRecord[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRecord(value: unknown): ConfirmationRecord | null {
  if (!isRecord(value)) return null;
  if (typeof value['hash'] !== 'string' || !/^[0-9a-f]{64}$/.test(value['hash'])) return null;
  if (value['kind'] !== 'person' && value['kind'] !== 'guild') return null;
  if (typeof value['code'] !== 'string' || !/^[0-9a-f]{8}$/.test(value['code'])) return null;
  if (typeof value['issuedAt'] !== 'number' || typeof value['expiresAt'] !== 'number') {
    return null;
  }
  if (value['usedAt'] !== undefined && typeof value['usedAt'] !== 'number') return null;
  return value as unknown as ConfirmationRecord;
}

/**
 * Durable confirmation-code store. Reads the file on every operation
 * (no cache to go stale across a restart), writes atomically, and
 * prunes expired/used records on every write so the file never grows
 * with dead codes.
 */
export class ConfirmationCodeStore {
  private readonly filePath: string;
  private readonly fs: TombstoneFs;

  constructor(opts: { dir: string; fs?: TombstoneFs }) {
    this.filePath = join(opts.dir, CONFIRMATIONS_FILENAME);
    this.fs = opts.fs ?? nodeTombstoneFs;
    this.fs.mkdirSync(opts.dir, { recursive: true });
  }

  /**
   * Issue a code for a tombstone hash. Replaces any live code for
   * the same hash — one active code per target, so a re-preview
   * invalidates the code from the earlier preview.
   */
  issue(hash: string, kind: TombstoneKind, now: number): { code: string; expiresAt: number } {
    const records = this.readAll();
    const code = randomBytes(4).toString('hex');
    const next = records.filter((record) => !(record.hash === hash && record.usedAt === undefined));
    next.push({ hash, kind, code, issuedAt: now, expiresAt: now + CONFIRM_CODE_TTL_MS });
    this.save(next, now);
    return { code, expiresAt: now + CONFIRM_CODE_TTL_MS };
  }

  /**
   * Consume a code: true only when a live, unused, unexpired record
   * matches the hash and code — and the consumption is persisted
   * before returning, so the same code can never execute twice.
   * False for a missing, mismatched, expired, or already-used code.
   * Never throws for a bad code: the caller maps false to a
   * validation error.
   */
  consume(hash: string, code: string, now: number): boolean {
    const records = this.readAll();
    const index = records.findIndex((record) => record.hash === hash);
    if (index === -1) return false;
    const record = records[index];
    if (record === undefined) return false;
    if (record.code !== code) return false;
    if (record.usedAt !== undefined) return false;
    if (now > record.expiresAt) return false;
    const next = records.map((entry, i) => (i === index ? { ...entry, usedAt: now } : entry));
    this.save(next, now);
    return true;
  }

  /** A live (unused, unexpired) code exists for this hash. For tests and /status diagnostics. */
  hasLiveCode(hash: string, now: number): boolean {
    return this.readAll().some(
      (record) => record.hash === hash && record.usedAt === undefined && now <= record.expiresAt,
    );
  }

  /** Read + validate the file. A missing file is empty; a corrupt
   * file is treated as empty for reads (no code can validate against
   * it — fail closed) and is overwritten on the next issue. */
  private readAll(): ConfirmationRecord[] {
    let raw: string;
    try {
      raw = this.fs.readFileSync(this.filePath, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return [];
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || parsed['version'] !== 1 || !Array.isArray(parsed['records'])) {
        return [];
      }
      const records: ConfirmationRecord[] = [];
      for (const entry of parsed['records'] as unknown[]) {
        const record = validateRecord(entry);
        if (record !== null) records.push(record);
      }
      return records;
    } catch {
      return [];
    }
  }

  /** Persist, pruning expired and used records first. Throws on a
   * filesystem failure — the caller must not act as if the code was
   * issued or consumed when the store did not persist. */
  private save(records: ConfirmationRecord[], now: number): void {
    const live = records.filter((record) => record.usedAt === undefined && now <= record.expiresAt);
    // A consumed record must stay in the file until it expires,
    // otherwise a second consume could not tell "used" from
    // "never issued" — but both answers are "refuse", so keeping
    // only live records is safe: used codes are dead either way.
    const payload: ConfirmationFile = { version: 1, records: live };
    const tmpPath = `${this.filePath}.tmp-${process.pid}`;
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
      try {
        this.fs.rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort cleanup; the save error below is the signal.
      }
      throw new ConfigError(
        `Confirmation-code store write failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }
}
