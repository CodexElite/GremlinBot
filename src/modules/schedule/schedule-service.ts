import type Database from 'better-sqlite3';
import type { SettingsService } from '../../config/settings-service.js';
import type { ActorTier } from '../../config/settings.js';
import type { Clock } from '../../core/clock.js';
import { NotAuthorizedError, ValidationError } from '../../core/errors.js';
import type { Logger } from '../../core/logger.js';
import { AuditRepository } from '../../db/repositories/audit-repository.js';
import { DashboardStateRepository } from '../../db/repositories/dashboard-state-repository.js';
import { OutboxRepository } from '../../db/repositories/outbox-repository.js';
import {
  ScheduleInstancesRepository,
  type ScheduleInstanceRow,
} from '../../db/repositories/schedule-instances-repository.js';
import {
  ScheduleSlotsRepository,
  type ScheduleSlotRow,
} from '../../db/repositories/schedule-slots-repository.js';
import {
  nextOccurrence,
  parseLocalTime,
  resolveLocalTime,
  weekKeyForInstant,
} from './local-time.js';
import {
  parseAddInstance,
  parseCreateSlot,
  parseMoveInstance,
  parseRestDay,
  parseTimeZone,
} from './validation.js';

/**
 * Schedule domain service (Phase 1, Slice 1).
 *
 * Owns the recurring template (`schedule_slots`) and concrete broadcasts
 * (`schedule_instances`): template CRUD, materialization 4 weeks ahead,
 * instance operations (add / move / tentative / rest / cancel / list).
 *
 * Rules enforced here, not only at the command layer (plan P1-28, R2-002):
 * every mutation takes an actor and requires moderator tier or above;
 * a denial is audited (actor ID, operation, timestamp only) and throws
 * NotAuthorizedError. Every mutation runs in ONE transaction with its
 * audit entry and its dashboard-edit outbox job (plan P1-20) — a
 * mutation is never persisted without its dashboard job.
 *
 * Times are stored as UTC epoch ms; the guild timezone (setting
 * `timezone`, default America/New_York) is read fresh on every call so
 * a config change takes effect immediately (criterion 6). A timezone
 * change never moves existing instances and never creates a second
 * instance for a week that already has one (P1-29).
 */

/** An actor for a mutating schedule operation. Validated at runtime
 * by `requireModerator` — never trusted from the type alone. */
export interface ScheduleActor {
  id: string;
  tier: ActorTier;
}

/** Result of one materialization run: instances created vs. already
 * covered (skipped). */
export interface MaterializationResult {
  created: number;
  skipped: number;
}

const MATERIALIZATION_WEEKS = 4;
const DAY_MS = 86400000;
const WEEK_MS = 7 * DAY_MS;
/**
 * Occurrence-identity match window (P1-R06): the same recurring
 * occurrence under a timezone change can sit up to the spread between
 * IANA offsets (26h) from its recalculated start, while adjacent
 * occurrences are ~7 days apart. 72h sits safely between the two.
 */
const OCCURRENCE_MATCH_WINDOW_MS = 72 * 60 * 60 * 1000;

/** Note recorded on an instance whose wall time was shifted for DST (P1-29). */
function dstShiftNote(localTime: string, shiftMinutes: number, date: string): string {
  return (
    `DST shift: ${localTime} does not exist on ${date} — ` +
    `starts ${shiftMinutes} min later (daylight saving time).`
  );
}

/**
 * The schedule domain service (see the module header for the
 * authorization and transaction rules). Every mutation takes an
 * actor, requires moderator tier or above, runs in one transaction
 * with its audit entry and its dashboard-edit outbox job, and wakes
 * the dashboard dispatcher when the transaction commits. Reads take
 * no actor. The timezone is read fresh on every call.
 */
export class ScheduleService {
  constructor(
    private readonly db: Database.Database,
    private readonly deps: {
      slots: ScheduleSlotsRepository;
      instances: ScheduleInstancesRepository;
      dashboardState: DashboardStateRepository;
      outbox: OutboxRepository;
      audit: AuditRepository;
      settings: SettingsService;
      clock: Clock;
      logger: Logger;
      guildId: string;
      /**
       * Slice 3: called after a dashboard-edit job is enqueued (still
       * inside the mutation transaction) so the dispatcher can wake
       * immediately (D-P1-02). The dispatcher's poll yields a
       * microtask first, so it cannot read the outbox until this
       * transaction commits. Optional — the 2 s poll covers the job
       * even without a wake.
       */
      notifyDashboardEdit?: () => void;
    },
  ) {
    // The dashboard-state repository is part of the Slice 1 surface even
    // though its lifecycle is Slice 3; keep the reference so the wiring
    // is complete and the repository is exercised by tests.
    void this.deps.dashboardState;
  }

  /**
   * Slice 3: attach the dispatcher wake after construction. The
   * dispatcher needs the lifecycle, which needs this service — the
   * wake callback is the late-bound link in that cycle (see
   * `src/index.ts`). The 2 s poll covers the job even if no listener
   * is attached.
   */
  setDashboardEditListener(notify: () => void): void {
    this.deps.notifyDashboardEdit = notify;
  }

  private inTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /** Guild timezone, read fresh on every call; default America/New_York. */
  getTimezone(): string {
    const stored = this.deps.settings.get('timezone');
    if (stored === undefined || stored === '') return 'America/New_York';
    return parseTimeZone(stored);
  }

  /**
   * Service-layer authorization (P1-28, P1-R07). The actor is validated
   * at runtime, not trusted from the type: a missing, null, or malformed
   * actor (no string id, no recognised tier) is denied, never
   * dereferenced. The denial audit is privacy-safe — it records the
   * actor ID only when it is a string, otherwise 'unknown', plus the
   * operation and timestamp; the malformed value itself is never
   * logged. On success this narrows the actor for the caller.
   */
  private requireModerator(actor: unknown, operation: string): asserts actor is ScheduleActor {
    // An actor is usable only with BOTH a string id (every mutation is
    // audited under it) and a recognised tier. A valid tier with no id
    // is still malformed — it would pass the tier check and then fail
    // the audit insert — so it is denied here.
    const hasId =
      typeof actor === 'object' && actor !== null && 'id' in actor && typeof actor.id === 'string';
    const actorId = hasId ? (actor as { id: string }).id : 'unknown';
    const tier =
      typeof actor === 'object' && actor !== null && 'tier' in actor ? actor.tier : undefined;
    if (hasId && (tier === 'owner' || tier === 'moderator')) return;
    this.deps.audit.record({
      actorId,
      action: 'schedule.denied',
      detail: { operation, at: new Date(this.deps.clock.now()).toISOString() },
    });
    this.deps.logger.warn({ actorId, operation }, 'schedule operation denied: insufficient tier');
    throw new NotAuthorizedError('Schedule commands require a moderator or the owner.');
  }

  /**
   * Enqueue one dashboard-edit job for this mutation (inside the
   * caller's transaction) and wake the dispatcher so it can dispatch
   * immediately after the transaction commits. The job is a trigger
   * only — the dispatcher regenerates the payload from DB state.
   */
  private enqueueDashboardEdit(reason: string, now: number): void {
    this.deps.outbox.enqueueDashboardEdit(this.deps.guildId, reason, now);
    this.deps.notifyDashboardEdit?.();
  }

  // ---- Templates ----

  /**
   * Create a recurring template (weekday + wall time + title).
   * Moderator-only; input is validated before any state change.
   * The creation, audit entry, and dashboard-edit job are one
   * transaction. Instances are materialized by `materialize()`,
   * not here.
   */
  createSlot(input: unknown, actor: unknown): ScheduleSlotRow {
    this.requireModerator(actor, 'schedule.slot.create');
    const parsed = parseCreateSlot(input);
    const now = this.deps.clock.now();
    const id = this.inTransaction(() => {
      const slotId = this.deps.slots.create(
        {
          weekday: parsed.weekday,
          localTime: parsed.localTime,
          title: parsed.title,
          category: parsed.category,
        },
        now,
      );
      this.deps.audit.record({
        actorId: actor.id,
        action: 'schedule.slot.created',
        detail: {
          slotId,
          weekday: parsed.weekday,
          localTime: parsed.localTime,
          title: parsed.title,
        },
      });
      this.enqueueDashboardEdit('slot-created', now);
      return slotId;
    });
    const slot = this.deps.slots.getById(id);
    if (slot === undefined) throw new ValidationError('Schedule slot was not created.');
    return slot;
  }

  /** All templates, active and disabled, in slot order. */
  listSlots(): ScheduleSlotRow[] {
    return this.deps.slots.listAll();
  }

  /** Active templates only (the set materialization iterates). */
  listActiveSlots(): ScheduleSlotRow[] {
    return this.deps.slots.listActive();
  }

  /**
   * Disable a template. Already-materialized future instances are left
   * untouched — they are concrete broadcasts, and silently cancelling
   * them would be a surprise; a moderator cancels them individually.
   * Materialization skips disabled slots, so no new instances appear.
   */
  disableSlot(slotId: number, actor: unknown): ScheduleSlotRow {
    this.requireModerator(actor, 'schedule.slot.disable');
    const slot = this.deps.slots.getById(slotId);
    if (slot === undefined) throw new ValidationError(`No schedule slot with id ${slotId}.`);
    if (slot.active === 0) return slot;
    const now = this.deps.clock.now();
    this.inTransaction(() => {
      this.deps.slots.setActive(slotId, false, now);
      this.deps.audit.record({
        actorId: actor.id,
        action: 'schedule.slot.disabled',
        detail: { slotId },
      });
      this.enqueueDashboardEdit('slot-disabled', now);
    });
    return this.deps.slots.getById(slotId) as ScheduleSlotRow;
  }

  // ---- Materialization ----

  /**
   * Generate instances 4 weeks ahead for every active slot, rolling.
   * Idempotent: re-running creates nothing (unique partial index + the
   * one-instance-per-slot-per-week rule). A system job, not an admin
   * command — no actor. Enqueues a dashboard-edit job only when it
   * created at least one instance.
   */
  materialize(): MaterializationResult {
    const now = this.deps.clock.now();
    const timeZone = this.getTimezone();
    // Horizon policy (reviewed against the plan, Issue #7): the horizon
    // is a fixed UTC instant, now + 28×24h. Across a DST transition the
    // window in local terms is 28 days ± 1 hour, so an occurrence within
    // an hour of the boundary can fall outside until the next rolling
    // run picks it up (the daily job self-heals within a day). The
    // horizon is a bound, not a promise that every occurrence within 28
    // local days exists at all times. This is the plan's "4 weeks
    // ahead" read as a UTC bound; it is not silently changed.
    const horizon = now + MATERIALIZATION_WEEKS * WEEK_MS;
    let created = 0;
    let skipped = 0;
    this.inTransaction(() => {
      for (const slot of this.deps.slots.listActive()) {
        let cursor = now;
        for (;;) {
          const occ = nextOccurrence(slot.weekday, slot.local_time, timeZone, cursor);
          if (occ.utcMs >= horizon) break;
          cursor = occ.utcMs;
          if (this.weekAlreadyCovered(slot.id, occ.utcMs)) {
            skipped += 1;
            continue;
          }
          const note = occ.shifted
            ? dstShiftNote(
                slot.local_time,
                occ.shiftMinutes,
                `${occ.year}-${String(occ.month).padStart(2, '0')}-${String(occ.day).padStart(2, '0')}`,
              )
            : null;
          const id = this.deps.instances.createIfAbsent(
            {
              slotId: slot.id,
              origin: 'recurring',
              startUtcMs: occ.utcMs,
              title: slot.title,
              category: slot.category,
              note,
            },
            now,
          );
          if (id === null) skipped += 1;
          else created += 1;
        }
      }
      if (created > 0) {
        this.deps.audit.record({
          actorId: 'system',
          action: 'schedule.materialized',
          detail: { created, skipped, at: new Date(now).toISOString() },
        });
        this.enqueueDashboardEdit('materialization', now);
      }
    });
    if (created > 0) {
      this.deps.logger.info({ created, skipped }, 'schedule materialized');
    }
    return { created, skipped };
  }

  /**
   * One instance per slot per occurrence (P1-29, P1-R06): true when the
   * recurring instance for this occurrence already exists — matched by
   * occurrence identity, not by the local week of its start. The match
   * is origin 'recurring' within the identity window around the
   * recalculated start, in ANY status: a cancelled occurrence stays
   * cancelled (a timezone change must not resurrect it) and a rest
   * occurrence stays rest. A moved instance never counts — its
   * destination week keeps its own regular occurrence; the moved
   * broadcast belongs to its originating week, represented here by its
   * cancelled original, which the window match finds. Matching by the
   * local week of the start was wrong both ways: a moved instance
   * suppressed its destination week, and a cancelled instance lost
   * coverage when a timezone change moved its start across a week
   * boundary.
   */
  private weekAlreadyCovered(slotId: number, occUtcMs: number): boolean {
    return (
      this.deps.instances.findRecurringNear(slotId, occUtcMs, OCCURRENCE_MATCH_WINDOW_MS) !==
      undefined
    );
  }

  // ---- Instances ----

  /**
   * Add a one-off broadcast (no template). The start must be in the
   * future and must not collide with a live instance at the same
   * instant — rest days collide deliberately (a rest day is a
   * concrete "no stream" marker, refused rather than overridden).
   * Moderator-only; creation, audit, and dashboard job are one
   * transaction.
   */
  addInstance(input: unknown, actor: unknown): ScheduleInstanceRow {
    this.requireModerator(actor, 'schedule.instance.add');
    const parsed = parseAddInstance(input);
    const now = this.deps.clock.now();
    if (parsed.startUtcMs <= now) {
      throw new ValidationError('A new broadcast must start in the future.');
    }
    if (this.deps.instances.findLiveAt(parsed.startUtcMs) !== undefined) {
      throw new ValidationError('Another broadcast is already scheduled at that time.');
    }
    const id = this.inTransaction(() => {
      const instanceId = this.deps.instances.create(
        {
          slotId: null,
          origin: 'additional',
          startUtcMs: parsed.startUtcMs,
          title: parsed.title,
          category: parsed.category,
          note: parsed.note,
          createdBy: actor.id,
        },
        now,
      );
      this.deps.audit.record({
        actorId: actor.id,
        action: 'schedule.instance.added',
        detail: { instanceId, startUtcMs: parsed.startUtcMs, title: parsed.title },
      });
      this.enqueueDashboardEdit('instance-added', now);
      return instanceId;
    });
    return this.deps.instances.getById(id) as ScheduleInstanceRow;
  }

  /**
   * Move: never edits a time in place. Cancels the original and creates
   * a linked moved instance (origin 'moved', original_start_utc set,
   * moved_from_instance_id set), copying title/category.
   */
  moveInstance(
    instanceId: number,
    input: unknown,
    actor: unknown,
  ): { original: ScheduleInstanceRow; moved: ScheduleInstanceRow } {
    this.requireModerator(actor, 'schedule.instance.move');
    const parsed = parseMoveInstance(input);
    const original = this.requireMovableInstance(instanceId);
    const now = this.deps.clock.now();
    if (parsed.newStartUtcMs <= now) {
      throw new ValidationError('The new start time must be in the future.');
    }
    if (this.deps.instances.findLiveAt(parsed.newStartUtcMs) !== undefined) {
      throw new ValidationError('Another broadcast is already scheduled at that time.');
    }
    const movedId = this.inTransaction(() => {
      this.deps.instances.setStatus(instanceId, 'cancelled', now);
      const created = this.deps.instances.create(
        {
          slotId: original.slot_id,
          origin: 'moved',
          startUtcMs: parsed.newStartUtcMs,
          // Chained moves keep the ROOT original's start: an instance
          // that was itself moved already carries it; a first move uses
          // the instance's own start (P1-R06 lineage).
          originalStartUtcMs: original.original_start_utc ?? original.scheduled_start_utc,
          movedFromInstanceId: original.id,
          title: original.title,
          category: original.category,
          note: parsed.note ?? original.note,
          createdBy: actor.id,
        },
        now,
      );
      this.deps.audit.record({
        actorId: actor.id,
        action: 'schedule.instance.moved',
        detail: {
          fromInstanceId: original.id,
          toInstanceId: created,
          fromStartUtcMs: original.scheduled_start_utc,
          toStartUtcMs: parsed.newStartUtcMs,
        },
      });
      this.enqueueDashboardEdit('instance-moved', now);
      return created;
    });
    return {
      original: this.deps.instances.getById(instanceId) as ScheduleInstanceRow,
      moved: this.deps.instances.getById(movedId) as ScheduleInstanceRow,
    };
  }

  /**
   * Mark an instance tentative. Only a `scheduled` instance can
   * become tentative; the dashboard renders the marker.
   */
  setTentative(instanceId: number, actor: unknown): ScheduleInstanceRow {
    return this.setInstanceStatus(instanceId, 'tentative', actor, 'schedule.instance.tentative');
  }

  /**
   * Mark an instance a rest day. Only a `scheduled` or `tentative`
   * instance can become rest; the dashboard renders `— Rest day`
   * and the occurrence is suppressed.
   */
  setRest(instanceId: number, actor: unknown): ScheduleInstanceRow {
    return this.setInstanceStatus(instanceId, 'rest', actor, 'schedule.instance.rest');
  }

  /**
   * Cancel an instance. `scheduled`, `tentative`, and `rest`
   * instances can be cancelled; a cancelled occurrence stays
   * cancelled (a timezone change must not resurrect it).
   */
  cancelInstance(instanceId: number, actor: unknown): ScheduleInstanceRow {
    return this.setInstanceStatus(instanceId, 'cancelled', actor, 'schedule.instance.cancelled');
  }

  /**
   * Shared status transition: validates the actor, the instance, and
   * the allowed source status, then applies the change, audit entry,
   * and dashboard job in one transaction.
   */
  private setInstanceStatus(
    instanceId: number,
    status: 'tentative' | 'rest' | 'cancelled',
    actor: unknown,
    action: string,
  ): ScheduleInstanceRow {
    this.requireModerator(actor, action);
    const instance = this.deps.instances.getById(instanceId);
    if (instance === undefined) {
      throw new ValidationError(`No schedule instance with id ${instanceId}.`);
    }
    const allowed: Record<string, string[]> = {
      tentative: ['scheduled'],
      rest: ['scheduled', 'tentative'],
      cancelled: ['scheduled', 'tentative', 'rest'],
    };
    const allowedFrom = allowed[status];
    if (allowedFrom === undefined || !allowedFrom.includes(instance.status)) {
      throw new ValidationError(
        `Cannot mark instance ${instanceId} as ${status} while it is ${instance.status}.`,
      );
    }
    const now = this.deps.clock.now();
    this.inTransaction(() => {
      this.deps.instances.setStatus(instanceId, status, now);
      this.deps.audit.record({
        actorId: actor.id,
        action,
        detail: { instanceId, fromStatus: instance.status, toStatus: status },
      });
      this.enqueueDashboardEdit(`instance-${status}`, now);
    });
    return this.deps.instances.getById(instanceId) as ScheduleInstanceRow;
  }

  /**
   * Rest day for a recurring slot on a local date: creates a rest
   * instance (origin 'recurring', status 'rest') that suppresses the
   * slot for that occurrence — materialization will not create a
   * scheduled instance for a week that already has one. If the
   * occurrence is already materialized as scheduled/tentative, that
   * instance is marked rest instead. The date must fall on the slot's
   * weekday.
   */
  createRestDay(slotId: number, input: unknown, actor: unknown): ScheduleInstanceRow {
    this.requireModerator(actor, 'schedule.rest_day.create');
    const parsed = parseRestDay(input);
    const slot = this.deps.slots.getById(slotId);
    if (slot === undefined) throw new ValidationError(`No schedule slot with id ${slotId}.`);
    if (slot.active === 0) {
      throw new ValidationError(`Schedule slot ${slotId} is disabled.`);
    }
    const timeZone = this.getTimezone();
    const dateParts = parsed.localDate.split('-').map(Number);
    const year = dateParts[0];
    const month = dateParts[1];
    const day = dateParts[2];
    if (year === undefined || month === undefined || day === undefined) {
      throw new ValidationError(`"${parsed.localDate}" is not a real calendar date.`);
    }
    const dateUtc = Date.UTC(year, month - 1, day);
    const roundTrip = new Date(dateUtc);
    if (
      roundTrip.getUTCFullYear() !== year ||
      roundTrip.getUTCMonth() + 1 !== month ||
      roundTrip.getUTCDate() !== day
    ) {
      throw new ValidationError(`"${parsed.localDate}" is not a real calendar date.`);
    }
    const localWeekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    if (localWeekday !== slot.weekday) {
      throw new ValidationError(
        `Slot "${slot.title}" recurs on weekday ${slot.weekday} (0 = Sunday), ` +
          `but ${parsed.localDate} is weekday ${localWeekday}.`,
      );
    }
    const { hour, minute } = parseLocalTime(slot.local_time);
    const resolved = resolveLocalTime(year, month, day, hour, minute, timeZone);
    const now = this.deps.clock.now();
    if (resolved.utcMs <= now) {
      throw new ValidationError('A rest day must be in the future.');
    }
    // Occurrence identity (P1-R06): an existing rest/scheduled instance
    // for this occurrence is found by the window match even after a
    // timezone change moved its UTC start, so a rest day is never
    // created twice for one occurrence.
    const existing = this.deps.instances.findRecurringNear(
      slotId,
      resolved.utcMs,
      OCCURRENCE_MATCH_WINDOW_MS,
    );
    // A DST shift is always recorded, even when the moderator also wrote
    // a note (P1-29): the shift is appended, never silently dropped.
    const dstNote = resolved.shifted
      ? dstShiftNote(slot.local_time, resolved.shiftMinutes, parsed.localDate)
      : null;
    const note =
      parsed.note === null ? dstNote : dstNote === null ? parsed.note : `${parsed.note} ${dstNote}`;
    const id = this.inTransaction(() => {
      let restId: number;
      if (existing !== undefined) {
        // Already a rest day: a no-op — nothing changed, so no audit
        // entry and no dashboard job.
        if (existing.status === 'rest') return existing.id;
        if (existing.status !== 'scheduled' && existing.status !== 'tentative') {
          throw new ValidationError(
            `Cannot mark the ${parsed.localDate} occurrence as a rest day while it is ${existing.status}.`,
          );
        }
        this.deps.instances.setStatus(existing.id, 'rest', now);
        if (note !== null) this.deps.instances.setNote(existing.id, note, now);
        restId = existing.id;
      } else {
        restId = this.deps.instances.create(
          {
            slotId: slot.id,
            origin: 'recurring',
            startUtcMs: resolved.utcMs,
            status: 'rest',
            title: slot.title,
            category: slot.category,
            note,
            createdBy: actor.id,
          },
          now,
        );
      }
      this.deps.audit.record({
        actorId: actor.id,
        action: 'schedule.rest_day.created',
        detail: { slotId, instanceId: restId, localDate: parsed.localDate },
      });
      this.enqueueDashboardEdit('rest-day', now);
      return restId;
    });
    return this.deps.instances.getById(id) as ScheduleInstanceRow;
  }

  // ---- Reads ----

  /** One instance by ID, or undefined. */
  getInstance(id: number): ScheduleInstanceRow | undefined {
    return this.deps.instances.getById(id);
  }

  /** One template by ID, or undefined. */
  getSlot(id: number): ScheduleSlotRow | undefined {
    return this.deps.slots.getById(id);
  }

  /**
   * Instances in the UTC window, for the dashboard's upcoming week:
   * `scheduled`, `tentative`, and `rest` only (cancelled/completed
   * never render). Ordered by start time.
   */
  listUpcoming(fromUtcMs: number, toUtcMs: number): ScheduleInstanceRow[] {
    return this.deps.instances.listUpcoming(fromUtcMs, toUtcMs);
  }

  /** Week key of the local week containing the instant (test helper surface). */
  weekKeyFor(utcMs: number): string {
    return weekKeyForInstant(utcMs, this.getTimezone());
  }

  /**
   * Load an instance that may be moved: it must exist and be
   * `scheduled` or `tentative` (a rest, cancelled, or completed
   * instance has no broadcast to move).
   */
  private requireMovableInstance(instanceId: number): ScheduleInstanceRow {
    const instance = this.deps.instances.getById(instanceId);
    if (instance === undefined) {
      throw new ValidationError(`No schedule instance with id ${instanceId}.`);
    }
    if (instance.status !== 'scheduled' && instance.status !== 'tentative') {
      throw new ValidationError(
        `Cannot move instance ${instanceId} while it is ${instance.status}.`,
      );
    }
    return instance;
  }
}
