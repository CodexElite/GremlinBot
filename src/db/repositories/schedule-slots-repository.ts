import type Database from 'better-sqlite3';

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

  create(slot: NewScheduleSlot, now = Date.now()): number {
    const result = this.db
      .prepare(
        `INSERT INTO schedule_slots (weekday, local_time, title, category, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(slot.weekday, slot.localTime, slot.title, slot.category, now, now);
    return Number(result.lastInsertRowid);
  }

  getById(id: number): ScheduleSlotRow | undefined {
    return this.db.prepare('SELECT * FROM schedule_slots WHERE id = ?').get(id) as
      | ScheduleSlotRow
      | undefined;
  }

  listAll(): ScheduleSlotRow[] {
    return this.db
      .prepare('SELECT * FROM schedule_slots ORDER BY weekday, local_time, id')
      .all() as ScheduleSlotRow[];
  }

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
}
