import type Database from 'better-sqlite3';

export type InstanceOrigin = 'recurring' | 'additional' | 'moved';
export type InstanceStatus = 'scheduled' | 'tentative' | 'cancelled' | 'rest' | 'completed';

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

  getById(id: number): ScheduleInstanceRow | undefined {
    return this.db.prepare('SELECT * FROM schedule_instances WHERE id = ?').get(id) as
      | ScheduleInstanceRow
      | undefined;
  }

  findBySlotAndStart(slotId: number, startUtcMs: number): ScheduleInstanceRow | undefined {
    return this.db
      .prepare('SELECT * FROM schedule_instances WHERE slot_id = ? AND scheduled_start_utc = ?')
      .get(slotId, startUtcMs) as ScheduleInstanceRow | undefined;
  }

  listBySlotInRange(slotId: number, fromUtcMs: number, toUtcMs: number): ScheduleInstanceRow[] {
    return this.db
      .prepare(
        `SELECT * FROM schedule_instances
         WHERE slot_id = ? AND scheduled_start_utc >= ? AND scheduled_start_utc < ?
         ORDER BY scheduled_start_utc`,
      )
      .all(slotId, fromUtcMs, toUtcMs) as ScheduleInstanceRow[];
  }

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
}
