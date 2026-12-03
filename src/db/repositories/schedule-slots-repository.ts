import type Database from 'better-sqlite3';
import { escapeLike } from '../json-scrub.js';
import { ANONYMIZED_ACTOR } from '../../core/constants.js';

/** One row of `schedule_slots`: a recurring weekly template. `weekday` is 0–6 with 0 = Sunday; `local_time` is 24-hour `HH:MM` in the guild timezone; `active` is 0 or 1. */
export interface ScheduleSlotRow {
  id: number;
  weekday: number;
  local_time: string;
  title: string;
  category: string | null;
  active: number;
  created_at: number;
  updated_at: number;
}

/** Fields for creating a template. The slot starts active; `category` may be null. */
export interface NewScheduleSlot {
  weekday: number;
  localTime: string;
  title: string;
  category: string | null;
}

/** Repository for the recurring template (`schedule_slots`). Template rows
 * are created and disabled, never edited in place and never deleted — a
 * changed pattern is a new slot (Spec §5). */
export class ScheduleSlotsRepository {
  constructor(private readonly db: Database.Database) {}

  /** Insert a new template (active). Returns the new row id. */
  create(slot: NewScheduleSlot, now = Date.now()): number {
    const result = this.db
      .prepare(
        `INSERT INTO schedule_slots (weekday, local_time, title, category, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(slot.weekday, slot.localTime, slot.title, slot.category, now, now);
    return Number(result.lastInsertRowid);
  }

  /** Read one template by id. Returns undefined when no such template exists. */
  getById(id: number): ScheduleSlotRow | undefined {
    return this.db.prepare('SELECT * FROM schedule_slots WHERE id = ?').get(id) as
      | ScheduleSlotRow
      | undefined;
  }

  /** All templates, active and disabled, ordered by weekday then time. */
  listAll(): ScheduleSlotRow[] {
    return this.db
      .prepare('SELECT * FROM schedule_slots ORDER BY weekday, local_time, id')
      .all() as ScheduleSlotRow[];
  }

  /** Active templates only, ordered by weekday then time. Materialization reads this — disabled templates materialize nothing. */
  listActive(): ScheduleSlotRow[] {
    return this.db
      .prepare('SELECT * FROM schedule_slots WHERE active = 1 ORDER BY weekday, local_time, id')
      .all() as ScheduleSlotRow[];
  }

  /** Disable (active = 0) or re-enable a template. Returns true when a row changed. */
  setActive(id: number, active: boolean, now = Date.now()): boolean {
    const result = this.db
      .prepare('UPDATE schedule_slots SET active = ?, updated_at = ? WHERE id = ?')
      .run(active ? 1 : 0, now, id);
    return result.changes > 0;
  }

  /** Search for any template whose rendered title or category names an identifier (deletion verification, R2-006, P1-R22). Templates have no actor column, but their title/category render on the dashboard — an identifier pasted into either is published every render until scrubbed. */
  countNaming(identifier: string): number {
    const row = this.db
      .prepare(
        'SELECT COUNT(*) AS n FROM schedule_slots WHERE title LIKE ? ESCAPE ? OR category LIKE ? ESCAPE ?',
      )
      .get(`%${escapeLike(identifier)}%`, '\\', `%${escapeLike(identifier)}%`, '\\') as {
      n: number;
    };
    return row.n;
  }

  /**
   * Purge step (P1-27, P1-R22): replace the identifier inside the
   * title/category of every template naming it. Templates are never
   * edited in place for schedule changes (Spec §5) — but a purge is
   * not a schedule change, it is a deletion, and leaving the
   * identifier in a rendered field would republish it. Returns the
   * rows changed.
   */
  scrubContent(identifier: string, now = Date.now()): number {
    const rows = this.db
      .prepare(
        'SELECT id, title, category FROM schedule_slots WHERE title LIKE ? ESCAPE ? OR category LIKE ? ESCAPE ?',
      )
      .all(`%${escapeLike(identifier)}%`, '\\', `%${escapeLike(identifier)}%`, '\\') as {
      id: number;
      title: string;
      category: string | null;
    }[];
    const update = this.db.prepare(
      'UPDATE schedule_slots SET title = ?, category = ?, updated_at = ? WHERE id = ?',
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
}
