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
    settings = new SettingsService(new SettingsRepository(db), audit, testLogger);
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
      // The Jan 4 week was already covered; the next 4 weeks are new.
      expect(result.created).toBe(12);
      expect(service.listUpcoming(MON_DEC_7_NOON_EST, nowMs + 28 * 86400000)).toHaveLength(24);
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
