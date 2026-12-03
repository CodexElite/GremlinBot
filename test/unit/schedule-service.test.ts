import type Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { SettingsService } from '../../src/config/settings-service.js';
import { NotAuthorizedError, ValidationError } from '../../src/core/errors.js';
import { AuditRepository } from '../../src/db/repositories/audit-repository.js';
import { DashboardStateRepository } from '../../src/db/repositories/dashboard-state-repository.js';
import { OutboxRepository } from '../../src/db/repositories/outbox-repository.js';
import { ScheduleInstancesRepository } from '../../src/db/repositories/schedule-instances-repository.js';
import { ScheduleSlotsRepository } from '../../src/db/repositories/schedule-slots-repository.js';
import { SettingsRepository } from '../../src/db/repositories/settings-repository.js';
import {
  ScheduleService,
  type ScheduleActor,
} from '../../src/modules/schedule/schedule-service.js';
import { createTestDb, FIXTURES, testLogger } from '../helpers.js';

const OWNER: ScheduleActor = { id: FIXTURES.ownerId, tier: 'owner' };
const MODERATOR: ScheduleActor = { id: FIXTURES.moderatorId, tier: 'moderator' };
const MEMBER: ScheduleActor = { id: FIXTURES.memberId, tier: 'member' };

/** Monday 2026-12-07 12:00 EST (17:00 UTC). */
const MON_DEC_7_NOON_EST = Date.UTC(2026, 11, 7, 17, 0);

function countAudit(db: Database.Database, action: string): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?').get(action) as {
    n: number;
  };
  return row.n;
}

describe('ScheduleService (Slice 1)', () => {
  let db: Database.Database;
  let service: ScheduleService;
  let outbox: OutboxRepository;
  let settings: SettingsService;
  let nowMs: number;

  beforeEach(() => {
    db = createTestDb();
    nowMs = MON_DEC_7_NOON_EST;
    const clock = { now: () => nowMs };
    const audit = new AuditRepository(db);
    settings = new SettingsService(db, new SettingsRepository(db), audit, testLogger);
    outbox = new OutboxRepository(db);
    service = new ScheduleService(db, {
      slots: new ScheduleSlotsRepository(db),
      instances: new ScheduleInstancesRepository(db),
      dashboardState: new DashboardStateRepository(db),
      outbox,
      audit,
      settings,
      clock,
      logger: testLogger,
      guildId: FIXTURES.guildId,
    });
  });

  function createMonWedFriSlots(): void {
    service.createSlot({ weekday: 1, localTime: '19:00', title: 'Monday Stream' }, OWNER);
    service.createSlot({ weekday: 3, localTime: '19:00', title: 'Wednesday Stream' }, OWNER);
    service.createSlot({ weekday: 5, localTime: '19:00', title: 'Friday Stream' }, OWNER);
  }

  describe('template CRUD + validation', () => {
    it('creates a slot, audits it, and enqueues one dashboard-edit job', () => {
      const slot = service.createSlot(
        { weekday: 1, localTime: '19:00', title: 'Monday Stream', category: 'Just Chatting' },
        MODERATOR,
      );
      expect(slot.active).toBe(1);
      expect(slot.weekday).toBe(1);
      expect(countAudit(db, 'schedule.slot.created')).toBe(1);
      expect(outbox.countPendingByKind('dashboard-edit')).toBe(1);
    });

    it('rejects invalid slot input (P1-05)', () => {
      expect(() =>
        service.createSlot({ weekday: 7, localTime: '19:00', title: 'X' }, OWNER),
      ).toThrow(ValidationError);
      expect(() =>
        service.createSlot({ weekday: 1, localTime: '25:00', title: 'X' }, OWNER),
      ).toThrow(ValidationError);
      expect(() =>
        service.createSlot({ weekday: 1, localTime: '19:00', title: '   ' }, OWNER),
      ).toThrow(ValidationError);
      expect(() =>
        service.createSlot({ weekday: 1, localTime: '19:00', title: 'x'.repeat(101) }, OWNER),
      ).toThrow(ValidationError);
      expect(service.listSlots()).toHaveLength(0);
      expect(outbox.countPendingByKind('dashboard-edit')).toBe(0);
    });

    it('disables a slot; materialization then skips it but keeps existing instances', () => {
      createMonWedFriSlots();
      expect(service.materialize().created).toBe(12);
      const wednesday = service.listSlots().find((s) => s.weekday === 3);
      service.disableSlot(wednesday?.id ?? 0, OWNER);
      expect(service.materialize()).toEqual({ created: 0, skipped: 8 });
      const upcoming = service.listUpcoming(nowMs, nowMs + 28 * 86400000);
      expect(upcoming.filter((i) => i.title === 'Wednesday Stream')).toHaveLength(4);
      expect(countAudit(db, 'schedule.slot.disabled')).toBe(1);
    });

    it('disabling an unknown slot fails', () => {
      expect(() => service.disableSlot(999, OWNER)).toThrow(ValidationError);
    });
  });

  describe('service-layer authorization (P1-28)', () => {
    it('rejects a member at the service layer, audits the denial, changes nothing', () => {
      expect(() =>
        service.createSlot({ weekday: 1, localTime: '19:00', title: 'X' }, MEMBER),
      ).toThrow(NotAuthorizedError);
      expect(countAudit(db, 'schedule.denied')).toBe(1);
      expect(service.listSlots()).toHaveLength(0);
      expect(outbox.countPendingByKind('dashboard-edit')).toBe(0);
    });

    it('allows owner and moderator', () => {
      service.createSlot({ weekday: 1, localTime: '19:00', title: 'Owner slot' }, OWNER);
      service.createSlot({ weekday: 3, localTime: '19:00', title: 'Mod slot' }, MODERATOR);
      expect(service.listSlots()).toHaveLength(2);
    });
  });

  describe('authorization order + malformed actors (P1-R07)', () => {
    it('an invalid request from an unauthorized actor is denied, not validated', () => {
      // Authorization runs BEFORE input validation: the denial must be
      // audited even though the input is also invalid.
      expect(() =>
        service.createSlot({ weekday: 7, localTime: '25:00', title: '' }, MEMBER),
      ).toThrow(NotAuthorizedError);
      expect(countAudit(db, 'schedule.denied')).toBe(1);
      expect(service.listSlots()).toHaveLength(0);
      expect(() => service.addInstance({ startUtcMs: -1, title: '' }, MEMBER)).toThrow(
        NotAuthorizedError,
      );
      expect(() => service.moveInstance(1, { newStartUtcMs: -1 }, MEMBER)).toThrow(
        NotAuthorizedError,
      );
      expect(() => service.createRestDay(1, { localDate: 'not-a-date' }, MEMBER)).toThrow(
        NotAuthorizedError,
      );
      expect(countAudit(db, 'schedule.denied')).toBe(4);
    });

    it('a valid actor with invalid input still gets a validation error', () => {
      expect(() =>
        service.createSlot({ weekday: 7, localTime: '19:00', title: 'X' }, OWNER),
      ).toThrow(ValidationError);
      expect(countAudit(db, 'schedule.denied')).toBe(0);
    });

    it('absent and malformed actors are denied safely and audited privacy-safely', () => {
      const badActors: unknown[] = [
        undefined,
        null,
        {},
        { id: FIXTURES.memberId },
        { id: FIXTURES.memberId, tier: 'superuser' },
        { tier: 'moderator' },
        'moderator',
        42,
      ];
      for (const badActor of badActors) {
        expect(() =>
          service.createSlot({ weekday: 1, localTime: '19:00', title: 'X' }, badActor),
        ).toThrow(NotAuthorizedError);
      }
      expect(countAudit(db, 'schedule.denied')).toBe(badActors.length);
      expect(service.listSlots()).toHaveLength(0);
      const deniedActorIds = db
        .prepare("SELECT actor_id FROM audit_log WHERE action = 'schedule.denied' ORDER BY id")
        .all() as { actor_id: string }[];
      expect(deniedActorIds.map((row) => row.actor_id)).toEqual([
        'unknown',
        'unknown',
        'unknown',
        FIXTURES.memberId,
        FIXTURES.memberId,
        'unknown',
        'unknown',
        'unknown',
      ]);
      // No denial detail ever contains the malformed value itself.
      const details = db
        .prepare("SELECT detail FROM audit_log WHERE action = 'schedule.denied'")
        .all() as { detail: string }[];
      expect(details.every((row) => !row.detail.includes('superuser'))).toBe(true);
    });

    it('materialization stays a system job with no actor', () => {
      service.createSlot({ weekday: 1, localTime: '19:00', title: 'Monday Stream' }, OWNER);
      expect(service.materialize().created).toBe(4);
      expect(countAudit(db, 'schedule.denied')).toBe(0);
    });
  });

  describe('materialization (P1-05)', () => {
    it('materializes Mon/Wed/Fri 19:00 EST four weeks ahead (12 instances)', () => {
      createMonWedFriSlots();
      const result = service.materialize();
      expect(result).toEqual({ created: 12, skipped: 0 });
      const upcoming = service.listUpcoming(nowMs, nowMs + 28 * 86400000);
      expect(upcoming).toHaveLength(12);
      expect(upcoming[0].scheduled_start_utc).toBe(Date.UTC(2026, 11, 8, 0, 0)); // Mon 19:00 EST
      expect(upcoming[1].scheduled_start_utc).toBe(Date.UTC(2026, 11, 10, 0, 0)); // Wed
      expect(upcoming[2].scheduled_start_utc).toBe(Date.UTC(2026, 11, 12, 0, 0)); // Fri
      expect(upcoming.every((i) => i.origin === 'recurring' && i.status === 'scheduled')).toBe(
        true,
      );
      expect(countAudit(db, 'schedule.materialized')).toBe(1);
      expect(outbox.countPendingByKind('dashboard-edit')).toBe(1);
    });

    it('is idempotent: re-running creates nothing and enqueues nothing new', () => {
      createMonWedFriSlots();
      service.materialize();
      expect(service.materialize()).toEqual({ created: 0, skipped: 12 });
      expect(service.listUpcoming(nowMs, nowMs + 28 * 86400000)).toHaveLength(12);
      // One pending job total (the first materialization's); no second job.
      expect(outbox.countPendingByKind('dashboard-edit')).toBe(1);
    });

    it('rolls forward: advancing the clock materializes the next weeks only', () => {
      createMonWedFriSlots();
      service.materialize();
      nowMs += 28 * 86400000; // Mon 2027-01-04 12:00 EST
      const result = service.materialize();
      // The first run covered Dec 7–Jan 1; the next 4 weeks are new.
      expect(result.created).toBe(12);
      expect(service.listUpcoming(MON_DEC_7_NOON_EST, nowMs + 28 * 86400000)).toHaveLength(24);
    });

    it('horizon is a fixed UTC instant: a DST-boundary occurrence waits for the next run (Issue #7)', () => {
      // Now is Sun Mar 8, 2026 01:00 EST — one hour before the gap.
      // Horizon is Apr 5 06:00 UTC; the Apr 5 02:30 EDT occurrence
      // (06:30 UTC) falls 30 minutes outside it, so it is not created
      // yet — and the next day’s rolling run picks it up.
      nowMs = Date.UTC(2026, 2, 8, 6, 0);
      service.createSlot({ weekday: 0, localTime: '02:30', title: 'Sunday Early' }, OWNER);
      expect(service.materialize().created).toBe(4); // Mar 8 (shifted), 15, 22, 29
      nowMs += 86400000;
      expect(service.materialize().created).toBe(1); // Apr 5
      const apr5 = service
        .listUpcoming(nowMs, nowMs + 28 * 86400000)
        .find((i) => i.scheduled_start_utc === Date.UTC(2026, 3, 5, 6, 30));
      expect(apr5).toBeDefined();
      expect(apr5?.note).toBeNull(); // not a gap day; no DST shift recorded
    });

    it('collision policy: live instances collide, cancelled ones do not, rest days do (Issue #7)', () => {
      createMonWedFriSlots();
      service.materialize();
      const monday = service.listUpcoming(nowMs, nowMs + 28 * 86400000)[0];
      // A live instance at the same instant collides.
      expect(() =>
        service.addInstance({ startUtcMs: monday.scheduled_start_utc, title: 'Clash' }, OWNER),
      ).toThrow(ValidationError);
      // Cancelling it frees the instant.
      service.cancelInstance(monday.id, OWNER);
      const added = service.addInstance(
        { startUtcMs: monday.scheduled_start_utc, title: 'Replacement' },
        OWNER,
      );
      expect(added.origin).toBe('additional');
      // A rest day is a deliberate no-stream marker: it collides rather
      // than being silently overridden.
      const wednesdaySlot = service.listSlots().find((s) => s.weekday === 3);
      const rest = service.createRestDay(
        wednesdaySlot?.id ?? 0,
        { localDate: '2026-12-09' },
        OWNER,
      );
      expect(() =>
        service.addInstance(
          { startUtcMs: rest.scheduled_start_utc, title: 'Onto rest day' },
          OWNER,
        ),
      ).toThrow(ValidationError);
    });
  });

  describe('atomic mutation + enqueue (P1-20)', () => {
    it('coalesces: successive mutations leave exactly one pending dashboard-edit job', () => {
      service.createSlot({ weekday: 1, localTime: '19:00', title: 'A' }, OWNER);
      service.createSlot({ weekday: 3, localTime: '19:00', title: 'B' }, OWNER);
      expect(outbox.countPendingByKind('dashboard-edit')).toBe(1);
      expect(outbox.countByState('superseded')).toBe(1);
    });
  });

  describe('instance operations', () => {
    it('adds an additional broadcast and rejects collisions and past times', () => {
      const start = Date.UTC(2026, 11, 12, 22, 0); // Sat Dec 12 17:00 EST
      const instance = service.addInstance(
        { startUtcMs: start, title: 'Extra Stream', note: 'charity' },
        MODERATOR,
      );
      expect(instance.origin).toBe('additional');
      expect(instance.slot_id).toBeNull();
      expect(instance.note).toBe('charity');
      expect(() => service.addInstance({ startUtcMs: start, title: 'Clash' }, OWNER)).toThrow(
        ValidationError,
      );
      expect(() => service.addInstance({ startUtcMs: nowMs - 1000, title: 'Past' }, OWNER)).toThrow(
        ValidationError,
      );
      expect(countAudit(db, 'schedule.instance.added')).toBe(1);
    });

    it('moves by cancelling the original and creating a linked moved instance', () => {
      createMonWedFriSlots();
      service.materialize();
      const original = service.listUpcoming(nowMs, nowMs + 28 * 86400000)[0];
      const newStart = Date.UTC(2026, 11, 9, 1, 0); // Tue Dec 8 20:00 EST
      const { original: cancelled, moved } = service.moveInstance(
        original.id,
        { newStartUtcMs: newStart },
        OWNER,
      );
      expect(cancelled.status).toBe('cancelled');
      expect(moved.origin).toBe('moved');
      expect(moved.scheduled_start_utc).toBe(newStart);
      expect(moved.original_start_utc).toBe(original.scheduled_start_utc);
      expect(moved.moved_from_instance_id).toBe(original.id);
      expect(moved.title).toBe(original.title);
      expect(moved.slot_id).toBe(original.slot_id);
      expect(countAudit(db, 'schedule.instance.moved')).toBe(1);
      // The moved slot still shows once in the upcoming list.
      expect(service.listUpcoming(nowMs, nowMs + 28 * 86400000)).toHaveLength(12);
    });

    it('refuses to move a cancelled instance or to a colliding time', () => {
      createMonWedFriSlots();
      service.materialize();
      const [first, second, third] = service.listUpcoming(nowMs, nowMs + 28 * 86400000);
      service.cancelInstance(first.id, OWNER);
      expect(() =>
        service.moveInstance(first.id, { newStartUtcMs: Date.UTC(2026, 11, 9, 1, 0) }, OWNER),
      ).toThrow(ValidationError);
      // Moving onto a cancelled instance's old time is fine (no live collision).
      const { moved } = service.moveInstance(
        second.id,
        { newStartUtcMs: first.scheduled_start_utc },
        OWNER,
      );
      expect(moved.scheduled_start_utc).toBe(first.scheduled_start_utc);
      // But moving onto a live instance's time collides.
      expect(() =>
        service.moveInstance(third.id, { newStartUtcMs: first.scheduled_start_utc }, OWNER),
      ).toThrow(ValidationError);
    });

    it('enforces status transitions (tentative → rest → cancelled)', () => {
      createMonWedFriSlots();
      service.materialize();
      const instance = service.listUpcoming(nowMs, nowMs + 28 * 86400000)[0];
      expect(service.setTentative(instance.id, OWNER).status).toBe('tentative');
      expect(service.setRest(instance.id, OWNER).status).toBe('rest');
      expect(service.cancelInstance(instance.id, OWNER).status).toBe('cancelled');
      expect(() => service.setTentative(instance.id, OWNER)).toThrow(ValidationError);
      expect(countAudit(db, 'schedule.instance.tentative')).toBe(1);
      expect(countAudit(db, 'schedule.instance.rest')).toBe(1);
      expect(countAudit(db, 'schedule.instance.cancelled')).toBe(1);
    });

    it('excludes cancelled instances from the upcoming list', () => {
      createMonWedFriSlots();
      service.materialize();
      const [first] = service.listUpcoming(nowMs, nowMs + 28 * 86400000);
      service.cancelInstance(first.id, OWNER);
      expect(service.listUpcoming(nowMs, nowMs + 28 * 86400000)).toHaveLength(11);
    });
  });

  describe('rest days (P1-05)', () => {
    it('marks a materialized occurrence as a rest day and suppresses re-materialization', () => {
      createMonWedFriSlots();
      service.materialize();
      const mondaySlot = service.listSlots().find((s) => s.weekday === 1);
      const rest = service.createRestDay(mondaySlot?.id ?? 0, { localDate: '2026-12-14' }, OWNER);
      expect(rest.status).toBe('rest');
      expect(rest.title).toBe('Monday Stream');
      expect(service.materialize()).toEqual({ created: 0, skipped: 12 });
      const upcoming = service.listUpcoming(nowMs, nowMs + 28 * 86400000);
      expect(upcoming.find((i) => i.id === rest.id)?.status).toBe('rest');
      expect(countAudit(db, 'schedule.rest_day.created')).toBe(1);
    });

    it('creates a rest instance beyond the materialization window', () => {
      createMonWedFriSlots();
      const mondaySlot = service.listSlots().find((s) => s.weekday === 1);
      const rest = service.createRestDay(mondaySlot?.id ?? 0, { localDate: '2027-01-11' }, OWNER);
      expect(rest.status).toBe('rest');
      expect(rest.scheduled_start_utc).toBe(Date.UTC(2027, 0, 12, 0, 0));
      // Materializing later must not create a scheduled instance that week.
      nowMs = Date.UTC(2027, 0, 4, 17, 0); // Mon Jan 4 12:00 EST
      const result = service.materialize();
      expect(
        service
          .listUpcoming(nowMs, nowMs + 28 * 86400000)
          .filter((i) => i.slot_id === (mondaySlot?.id ?? 0) && i.status === 'scheduled')
          .map((i) => new Date(i.scheduled_start_utc).toISOString().slice(0, 10)),
      ).not.toContain('2027-01-12');
      expect(result.created).toBeGreaterThan(0);
    });

    it('rejects a rest day on the wrong weekday, in the past, or for a disabled slot', () => {
      createMonWedFriSlots();
      const mondaySlot = service.listSlots().find((s) => s.weekday === 1);
      expect(() =>
        service.createRestDay(mondaySlot?.id ?? 0, { localDate: '2026-12-15' }, OWNER),
      ).toThrow(ValidationError); // Tuesday
      expect(() =>
        service.createRestDay(mondaySlot?.id ?? 0, { localDate: '2026-11-30' }, OWNER),
      ).toThrow(ValidationError); // past Monday
      service.disableSlot(mondaySlot?.id ?? 0, OWNER);
      expect(() =>
        service.createRestDay(mondaySlot?.id ?? 0, { localDate: '2026-12-21' }, OWNER),
      ).toThrow(ValidationError);
    });
  });

  describe('DST edges (P1-29)', () => {
    it('shifts a gap occurrence forward and records the shift on the note', () => {
      nowMs = Date.UTC(2026, 2, 6, 17, 0); // Fri Mar 6, 2026 12:00 EST
      service.createSlot({ weekday: 0, localTime: '02:30', title: 'Sunday Early' }, OWNER);
      const result = service.materialize();
      expect(result.created).toBe(4);
      const upcoming = service.listUpcoming(nowMs, nowMs + 28 * 86400000);
      const gapDay = upcoming.find((i) => i.scheduled_start_utc === Date.UTC(2026, 2, 8, 7, 30));
      expect(gapDay).toBeDefined();
      expect(gapDay?.note).toContain('DST shift');
      // The following Sundays are normal EDT 02:30 = 06:30 UTC.
      expect(upcoming[1].scheduled_start_utc).toBe(Date.UTC(2026, 2, 15, 6, 30));
    });

    it('resolves a fold occurrence to the first occurrence', () => {
      nowMs = Date.UTC(2026, 9, 30, 16, 0); // Fri Oct 30, 2026 12:00 EDT
      service.createSlot({ weekday: 0, localTime: '01:30', title: 'Sunday Early' }, OWNER);
      service.materialize();
      const upcoming = service.listUpcoming(nowMs, nowMs + 28 * 86400000);
      expect(upcoming[0].scheduled_start_utc).toBe(Date.UTC(2026, 10, 1, 5, 30)); // 01:30 EDT
      expect(upcoming[1].scheduled_start_utc).toBe(Date.UTC(2026, 10, 8, 6, 30)); // 01:30 EST
    });

    it('a timezone change never moves existing instances or duplicates a week', () => {
      createMonWedFriSlots();
      service.materialize();
      settings.set('timezone', 'America/Chicago', OWNER);
      expect(service.getTimezone()).toBe('America/Chicago');
      expect(service.materialize()).toEqual({ created: 0, skipped: 12 });
      const upcoming = service.listUpcoming(nowMs, nowMs + 28 * 86400000);
      expect(upcoming).toHaveLength(12);
      expect(upcoming[0].scheduled_start_utc).toBe(Date.UTC(2026, 11, 8, 0, 0)); // unchanged
      // Advance into the covered window: the Dec 28 / Dec 30 / Jan 1 weeks
      // already have New York instances, so the Chicago occurrences for
      // those weeks must be skipped, not duplicated — only the Jan 4 and
      // Jan 11 weeks are new, in Chicago local time.
      nowMs = Date.UTC(2026, 11, 21, 17, 0); // Mon Dec 21 12:00 EST
      const result = service.materialize();
      expect(result).toEqual({ created: 6, skipped: 6 });
      const all = service.listUpcoming(MON_DEC_7_NOON_EST, nowMs + 28 * 86400000);
      expect(all).toHaveLength(18);
      const dec28Monday = all.find(
        (i) =>
          i.title === 'Monday Stream' && i.scheduled_start_utc === Date.UTC(2026, 11, 29, 0, 0),
      );
      expect(dec28Monday).toBeDefined(); // the New York instance, unchanged
      expect(
        all.filter(
          (i) =>
            i.title === 'Monday Stream' && i.scheduled_start_utc === Date.UTC(2026, 11, 29, 1, 0),
        ),
      ).toHaveLength(0); // no Chicago duplicate for that week
      const jan6Wednesday = all.find((i) => i.scheduled_start_utc === Date.UTC(2027, 0, 7, 1, 0));
      expect(jan6Wednesday?.title).toBe('Wednesday Stream'); // 19:00 CST
    });

    it('fails closed on an invalid stored timezone', () => {
      new SettingsRepository(db).upsert('timezone', 'Not/AZone', FIXTURES.ownerId);
      expect(() => service.getTimezone()).toThrow(ValidationError);
      expect(() => service.materialize()).toThrow(ValidationError);
    });
  });

  describe('occurrence identity (P1-R06)', () => {
    it('a cross-week move does not suppress the destination week’s regular occurrence', () => {
      service.createSlot({ weekday: 0, localTime: '19:00', title: 'Sunday Stream' }, OWNER);
      service.materialize();
      const jan3 = service
        .listUpcoming(nowMs, nowMs + 28 * 86400000)
        .find((i) => i.scheduled_start_utc === Date.UTC(2027, 0, 4, 0, 0));
      expect(jan3).toBeDefined();
      // Move the Jan 3 broadcast to Monday Jan 11 — into the week whose
      // regular occurrence is Sunday Jan 17.
      service.moveInstance(jan3?.id ?? 0, { newStartUtcMs: Date.UTC(2027, 0, 12, 0, 0) }, OWNER);
      nowMs = Date.UTC(2027, 0, 4, 17, 0); // Mon Jan 4 12:00 EST
      const result = service.materialize();
      expect(result.created).toBe(4); // Jan 10, 17, 24, 31
      const upcoming = service.listUpcoming(nowMs, nowMs + 28 * 86400000);
      const jan17 = upcoming.find((i) => i.scheduled_start_utc === Date.UTC(2027, 0, 18, 0, 0));
      expect(jan17?.origin).toBe('recurring');
      expect(jan17?.status).toBe('scheduled');
      expect(
        upcoming.find((i) => i.scheduled_start_utc === Date.UTC(2027, 0, 12, 0, 0))?.origin,
      ).toBe('moved');
    });

    it('chained moves keep lineage and never suppress later regular occurrences', () => {
      service.createSlot({ weekday: 0, localTime: '19:00', title: 'Sunday Stream' }, OWNER);
      service.materialize();
      const jan3 = service
        .listUpcoming(nowMs, nowMs + 28 * 86400000)
        .find((i) => i.scheduled_start_utc === Date.UTC(2027, 0, 4, 0, 0));
      const first = service.moveInstance(
        jan3?.id ?? 0,
        { newStartUtcMs: Date.UTC(2027, 0, 12, 0, 0) },
        OWNER,
      ).moved;
      const second = service.moveInstance(
        first.id,
        { newStartUtcMs: Date.UTC(2027, 0, 19, 0, 0) },
        OWNER,
      ).moved;
      const third = service.moveInstance(
        second.id,
        { newStartUtcMs: Date.UTC(2027, 0, 26, 0, 0) },
        OWNER,
      ).moved;
      expect(third.moved_from_instance_id).toBe(second.id);
      expect(second.moved_from_instance_id).toBe(first.id);
      expect(third.original_start_utc).toBe(Date.UTC(2027, 0, 4, 0, 0));
      expect(service.getInstance(first.id)?.status).toBe('cancelled');
      expect(service.getInstance(second.id)?.status).toBe('cancelled');
      nowMs = Date.UTC(2027, 0, 4, 17, 0);
      const result = service.materialize();
      expect(result.created).toBe(4); // Jan 10, 17, 24, 31 — incl. Jan 31, whose week holds the live moved instance
      const jan31 = service
        .listUpcoming(nowMs, nowMs + 28 * 86400000)
        .find((i) => i.scheduled_start_utc === Date.UTC(2027, 1, 1, 0, 0));
      expect(jan31?.origin).toBe('recurring');
    });

    it('a cancelled occurrence is not resurrected by a timezone change', () => {
      service.createSlot({ weekday: 1, localTime: '19:00', title: 'Monday Stream' }, OWNER);
      service.materialize();
      const dec14 = service
        .listUpcoming(nowMs, nowMs + 28 * 86400000)
        .find((i) => i.scheduled_start_utc === Date.UTC(2026, 11, 15, 0, 0));
      service.cancelInstance(dec14?.id ?? 0, OWNER);
      settings.set('timezone', 'America/Chicago', OWNER);
      const result = service.materialize();
      expect(result).toEqual({ created: 0, skipped: 4 });
      const all = service.listUpcoming(nowMs, nowMs + 28 * 86400000);
      expect(all).toHaveLength(3); // the cancelled Dec 14 stays cancelled
      expect(
        service
          .listUpcoming(nowMs, nowMs + 28 * 86400000)
          .find((i) => i.scheduled_start_utc === Date.UTC(2026, 11, 15, 1, 0)),
      ).toBeUndefined(); // no resurrected Chicago-time copy
    });

    it('a rest day is not duplicated by a timezone change', () => {
      service.createSlot({ weekday: 1, localTime: '19:00', title: 'Monday Stream' }, OWNER);
      service.materialize();
      const mondaySlot = service.listSlots().find((s) => s.weekday === 1);
      const rest = service.createRestDay(mondaySlot?.id ?? 0, { localDate: '2026-12-14' }, OWNER);
      settings.set('timezone', 'America/Chicago', OWNER);
      const again = service.createRestDay(mondaySlot?.id ?? 0, { localDate: '2026-12-14' }, OWNER);
      expect(again.id).toBe(rest.id);
      const restInstances = service
        .listUpcoming(nowMs, nowMs + 28 * 86400000)
        .filter((i) => i.status === 'rest');
      expect(restInstances).toHaveLength(1);
      expect(service.materialize()).toEqual({ created: 0, skipped: 4 });
    });

    it('a week-boundary shift does not resurrect a cancelled occurrence', () => {
      service.createSlot({ weekday: 0, localTime: '19:00', title: 'Sunday Stream' }, OWNER);
      service.materialize();
      const dec13 = service
        .listUpcoming(nowMs, nowMs + 28 * 86400000)
        .find((i) => i.scheduled_start_utc === Date.UTC(2026, 11, 14, 0, 0));
      service.cancelInstance(dec13?.id ?? 0, OWNER);
      // In Pacific/Auckland the cancelled instance (Dec 14 00:00 UTC) is
      // Monday Dec 14 13:00 NZDT — a different local week than the
      // New York Sunday Dec 13 it was created for.
      settings.set('timezone', 'Pacific/Auckland', OWNER);
      const result = service.materialize();
      expect(result).toEqual({ created: 0, skipped: 4 });
      const all = service.listUpcoming(nowMs, nowMs + 28 * 86400000);
      expect(all).toHaveLength(3);
      expect(
        all.find((i) => i.scheduled_start_utc === Date.UTC(2026, 11, 13, 6, 0)),
      ).toBeUndefined(); // no Auckland-time copy of the cancelled Dec 13
    });
  });

  describe('dashboard-state repository (Slice 1 surface)', () => {
    it('upserts and reads the dashboard anchor', () => {
      const repo = new DashboardStateRepository(db);
      expect(repo.get(FIXTURES.guildId)).toBeUndefined();
      repo.upsert(FIXTURES.guildId, { channelId: FIXTURES.channelId });
      expect(repo.get(FIXTURES.guildId)?.channel_id).toBe(FIXTURES.channelId);
      expect(repo.get(FIXTURES.guildId)?.message_id).toBeNull();
      repo.upsert(FIXTURES.guildId, { messageId: '999999999999999999' });
      const row = repo.get(FIXTURES.guildId);
      expect(row?.channel_id).toBe(FIXTURES.channelId);
      expect(row?.message_id).toBe('999999999999999999');
    });
  });
});
