import type Database from 'better-sqlite3';
import { escapeLike } from '../json-scrub.js';
import { ANONYMIZED_ACTOR } from '../../core/constants.js';

/** Where a concrete broadcast came from. `recurring` is materialized from a template; `additional` is a one-off; `moved` is the replacement created when an original is moved (its `original_start_utc` is the root start, never the intermediate one). */
export type InstanceOrigin = 'recurring' | 'additional' | 'moved';
/** Lifecycle of a broadcast. `rest` is a deliberate no-stream marker and still collides with new instances; `cancelled` does not. */
export type InstanceStatus = 'scheduled' | 'tentative' | 'cancelled' | 'rest' | 'completed';

/** One row of `schedule_instances`: a concrete broadcast at a UTC instant. Times are UTC epoch ms; display converts to the guild timezone. */
export interface ScheduleInstanceRow {
  id: number;
  slot_id: number | null;
  origin: InstanceOrigin;
  scheduled_start_utc: number;
  original_start_utc: number | null;
  moved_from_instance_id: number | null;
  status: InstanceStatus;
  title: string;
  category: string | null;
  note: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

/**
 * Fields for creating an instance. Only `slotId`, `origin`,
 * `startUtcMs` and `title` are required; everything else defaults
 * (`status` to `scheduled`, the rest to null). `originalStartUtcMs`
 * and `movedFromInstanceId` are set only for `moved` instances.
 */
export interface NewScheduleInstance {
  slotId: number | null;
  origin: InstanceOrigin;
  startUtcMs: number;
  originalStartUtcMs?: number | null;
  movedFromInstanceId?: number | null;
  status?: InstanceStatus;
  title: string;
  category?: string | null;
  note?: string | null;
  createdBy?: string | null;
}

/** Repository for concrete broadcasts (`schedule_instances`). Instances are
 * never edited in place for a time change — a move cancels the original and
 * creates a linked moved instance (Spec §5). */
export class ScheduleInstancesRepository {
  constructor(private readonly db: Database.Database) {}

  /** Insert a new instance. Returns the new row id. The caller owns collision policy — this does not check for one (see `findLiveAt`). */
  create(instance: NewScheduleInstance, now = Date.now()): number {
    const result = this.db
      .prepare(
        `INSERT INTO schedule_instances
           (slot_id, origin, scheduled_start_utc, original_start_utc, moved_from_instance_id,
            status, title, category, note, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        instance.slotId,
        instance.origin,
        instance.startUtcMs,
        instance.originalStartUtcMs ?? null,
        instance.movedFromInstanceId ?? null,
        instance.status ?? 'scheduled',
        instance.title,
        instance.category ?? null,
        instance.note ?? null,
        instance.createdBy ?? null,
        now,
        now,
      );
    return Number(result.lastInsertRowid);
  }

  /**
   * Idempotent insert for materialization: returns the new id, or null when
   * the unique partial index (`uq_schedule_instances_slot_start`) already
   * covers this slot + start. Re-running materialization creates nothing.
   */
  createIfAbsent(instance: NewScheduleInstance, now = Date.now()): number | null {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO schedule_instances
           (slot_id, origin, scheduled_start_utc, original_start_utc, moved_from_instance_id,
            status, title, category, note, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        instance.slotId,
        instance.origin,
        instance.startUtcMs,
        instance.originalStartUtcMs ?? null,
        instance.movedFromInstanceId ?? null,
        instance.status ?? 'scheduled',
        instance.title,
        instance.category ?? null,
        instance.note ?? null,
        instance.createdBy ?? null,
        now,
        now,
      );
    return result.changes > 0 ? Number(result.lastInsertRowid) : null;
  }

  /** Read one instance by id. Returns undefined when no such instance exists. */
  getById(id: number): ScheduleInstanceRow | undefined {
    return this.db.prepare('SELECT * FROM schedule_instances WHERE id = ?').get(id) as
      | ScheduleInstanceRow
      | undefined;
  }

  /**
   * Occurrence identity (P1-R06): the recurring instance for a slot near
   * a given instant, closest first. Origin 'recurring' only, start
   * within ±windowMs. A timezone change can move the same occurrence's
   * UTC start by up to the spread between IANA offsets (26h); adjacent
   * occurrences are ~7 days apart, so a 72h window identifies the same
   * occurrence without ever matching a neighbouring week. Any status
   * counts — a cancelled occurrence stays cancelled, a rest occurrence
   * stays rest. Moved and additional instances never match: a moved
   * broadcast belongs to its originating week (via its cancelled
   * original, which this finds), not its destination week.
   */
  findRecurringNear(
    slotId: number,
    startUtcMs: number,
    windowMs: number,
  ): ScheduleInstanceRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM schedule_instances
         WHERE slot_id = ? AND origin = 'recurring'
           AND scheduled_start_utc >= ? AND scheduled_start_utc <= ?
         ORDER BY ABS(scheduled_start_utc - ?) ASC LIMIT 1`,
      )
      .get(slotId, startUtcMs - windowMs, startUtcMs + windowMs, startUtcMs) as
      | ScheduleInstanceRow
      | undefined;
  }

  /** All instances of a slot, earliest first, any status. */
  listBySlot(slotId: number): ScheduleInstanceRow[] {
    return this.db
      .prepare('SELECT * FROM schedule_instances WHERE slot_id = ? ORDER BY scheduled_start_utc')
      .all(slotId) as ScheduleInstanceRow[];
  }

  /** Upcoming visible instances (cancelled/completed excluded), earliest first. */
  listUpcoming(fromUtcMs: number, toUtcMs: number): ScheduleInstanceRow[] {
    return this.db
      .prepare(
        `SELECT * FROM schedule_instances
         WHERE scheduled_start_utc >= ? AND scheduled_start_utc < ?
           AND status IN ('scheduled', 'tentative', 'rest')
         ORDER BY scheduled_start_utc, id`,
      )
      .all(fromUtcMs, toUtcMs) as ScheduleInstanceRow[];
  }

  /** Any non-cancelled instance starting at exactly this instant (collision check). */
  findLiveAt(startUtcMs: number): ScheduleInstanceRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM schedule_instances
         WHERE scheduled_start_utc = ? AND status != 'cancelled' LIMIT 1`,
      )
      .get(startUtcMs) as ScheduleInstanceRow | undefined;
  }

  /** Status change only — never a time change. Returns true when a row changed. */
  setStatus(id: number, status: InstanceStatus, now = Date.now()): boolean {
    const result = this.db
      .prepare('UPDATE schedule_instances SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, now, id);
    return result.changes > 0;
  }

  /** Replace the note on an instance. Returns true when a row changed. */
  setNote(id: number, note: string | null, now = Date.now()): boolean {
    const result = this.db
      .prepare('UPDATE schedule_instances SET note = ?, updated_at = ? WHERE id = ?')
      .run(note, now, id);
    return result.changes > 0;
  }

  /** Search for any instance naming an identifier (deletion verification, R2-006). Covers the attribution column, the note, AND the rendered title/category (P1-R22): a title or category naming the identifier is published on the dashboard every render until scrubbed. */
  countNaming(identifier: string): number {
    const like = `%${escapeLike(identifier)}%`;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM schedule_instances
         WHERE created_by = ? OR note LIKE ? ESCAPE ? OR title LIKE ? ESCAPE ? OR category LIKE ? ESCAPE ?`,
      )
      .get(identifier, like, '\\', like, '\\', like, '\\') as { n: number };
    return row.n;
  }

  /**
   * Purge step (P1-27): replace a creator's ID with the anonymized
   * marker on every instance they created. The instance survives —
   * only the attribution changes (D-P1-03). Returns the rows changed.
   */
  anonymizeCreatedBy(identifier: string): number {
    return this.db
      .prepare('UPDATE schedule_instances SET created_by = ? WHERE created_by = ?')
      .run(ANONYMIZED_ACTOR, identifier).changes;
  }

  /**
   * Purge step (P1-27): replace the identifier inside the note of
   * every instance whose note names it. Notes that only mention the
   * identifier in passing keep their text with the ID replaced,
   * instead of losing the whole note. Returns the rows changed.
   */

  /**
   * Purge step (P1-27, P1-R22): replace the identifier inside the
   * rendered title/category of every instance naming it — the same
   * treatment as notes, for the same reason: either field is
   * published on the dashboard. Returns the rows changed.
   */
  scrubTitles(identifier: string, now = Date.now()): number {
    const rows = this.db
      .prepare(
        'SELECT id, title, category FROM schedule_instances WHERE title LIKE ? ESCAPE ? OR category LIKE ? ESCAPE ?',
      )
      .all(`%${escapeLike(identifier)}%`, '\\', `%${escapeLike(identifier)}%`, '\\') as {
      id: number;
      title: string;
      category: string | null;
    }[];
    const update = this.db.prepare(
      'UPDATE schedule_instances SET title = ?, category = ?, updated_at = ? WHERE id = ?',
    );
    let changed = 0;
    for (const row of rows) {
      const title = row.title.includes(identifier)
        ? row.title.split(identifier).join(ANONYMIZED_ACTOR)
        : row.title;
      const category =
        row.category !== null && row.category.includes(identifier)
          ? row.category.split(identifier).join(ANONYMIZED_ACTOR)
          : row.category;
      if (title === row.title && category === row.category) continue;
      update.run(title, category, now, row.id);
      changed += 1;
    }
    return changed;
  }
  scrubNotes(identifier: string, now = Date.now()): number {
    const rows = this.db
      .prepare('SELECT id, note FROM schedule_instances WHERE note LIKE ? ESCAPE ?')
      .all(`%${escapeLike(identifier)}%`, '\\') as { id: number; note: string | null }[];
    const update = this.db.prepare(
      'UPDATE schedule_instances SET note = ?, updated_at = ? WHERE id = ?',
    );
    let changed = 0;
    for (const row of rows) {
      if (row.note === null || !row.note.includes(identifier)) continue;
      update.run(row.note.split(identifier).join(ANONYMIZED_ACTOR), now, row.id);
      changed += 1;
    }
    return changed;
  }
}
