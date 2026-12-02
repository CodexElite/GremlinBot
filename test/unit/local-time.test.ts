import { describe, expect, it } from 'vitest';
import { ValidationError } from '../../src/core/errors.js';
import {
  nextOccurrence,
  parseLocalTime,
  partsInZone,
  resolveLocalTime,
  validateTimeZone,
  weekKeyForInstant,
  weekKeyForLocalDate,
} from '../../src/modules/schedule/local-time.js';

const NY = 'America/New_York';

describe('partsInZone', () => {
  it('reads winter (EST) and summer (EDT) offsets', () => {
    const winter = partsInZone(Date.UTC(2026, 0, 15, 17, 0), NY);
    expect(winter).toMatchObject({
      year: 2026,
      month: 1,
      day: 15,
      hour: 12,
      minute: 0,
      weekday: 4,
    });
    const summer = partsInZone(Date.UTC(2026, 6, 15, 23, 0), NY);
    expect(summer).toMatchObject({
      year: 2026,
      month: 7,
      day: 15,
      hour: 19,
      minute: 0,
      weekday: 3,
    });
  });
});

describe('resolveLocalTime', () => {
  it('resolves a winter evening (EST, UTC-5)', () => {
    expect(resolveLocalTime(2026, 1, 15, 19, 0, NY)).toEqual({
      utcMs: Date.UTC(2026, 0, 16, 0, 0),
      shifted: false,
      shiftMinutes: 0,
    });
  });

  it('resolves a summer evening (EDT, UTC-4)', () => {
    expect(resolveLocalTime(2026, 7, 15, 19, 0, NY)).toEqual({
      utcMs: Date.UTC(2026, 6, 15, 23, 0),
      shifted: false,
      shiftMinutes: 0,
    });
  });

  it('shifts a spring-forward gap time forward by the gap (P1-29)', () => {
    // 2026-03-08 02:30 does not exist in America/New_York (02:00 → 03:00).
    const resolved = resolveLocalTime(2026, 3, 8, 2, 30, NY);
    expect(resolved).toEqual({
      utcMs: Date.UTC(2026, 2, 8, 7, 30), // 03:30 EDT
      shifted: true,
      shiftMinutes: 60,
    });
  });

  it('resolves a fall-back fold time to the FIRST occurrence (P1-29)', () => {
    // 2026-11-01 01:30 occurs twice; the first is 01:30 EDT (05:30 UTC).
    expect(resolveLocalTime(2026, 11, 1, 1, 30, NY)).toEqual({
      utcMs: Date.UTC(2026, 10, 1, 5, 30),
      shifted: false,
      shiftMinutes: 0,
    });
  });
});

describe('nextOccurrence', () => {
  it('finds the next weekday strictly after now', () => {
    // Monday 2026-12-07 12:00 EST; next Wednesday 19:00 is Dec 9.
    const occ = nextOccurrence(3, '19:00', NY, Date.UTC(2026, 11, 7, 17, 0));
    expect(occ.utcMs).toBe(Date.UTC(2026, 11, 10, 0, 0));
    expect(occ.shifted).toBe(false);
  });

  it('returns the same day when the time is still ahead', () => {
    const occ = nextOccurrence(1, '19:00', NY, Date.UTC(2026, 11, 7, 17, 0));
    expect(occ.utcMs).toBe(Date.UTC(2026, 11, 8, 0, 0));
  });

  it('skips to next week when today’s time has passed', () => {
    // Monday 20:00 EST; next Monday 19:00 is Dec 14.
    const occ = nextOccurrence(1, '19:00', NY, Date.UTC(2026, 11, 8, 1, 0));
    expect(occ.utcMs).toBe(Date.UTC(2026, 11, 15, 0, 0));
  });

  it('reports a DST shift on the gap day', () => {
    // Friday 2026-03-06 12:00 EST; next Sunday 02:30 is the gap day.
    const occ = nextOccurrence(0, '02:30', NY, Date.UTC(2026, 2, 6, 17, 0));
    expect(occ.utcMs).toBe(Date.UTC(2026, 2, 8, 7, 30));
    expect(occ.shifted).toBe(true);
    expect(occ.shiftMinutes).toBe(60);
  });
});

describe('week keys', () => {
  it('keys a Wednesday by its Monday', () => {
    expect(weekKeyForLocalDate(2026, 12, 9, 3)).toBe('2026-12-07');
  });

  it('keys a Sunday by the previous Monday', () => {
    expect(weekKeyForLocalDate(2026, 12, 6, 0)).toBe('2026-11-30');
  });

  it('keys an instant by its local week', () => {
    // Sunday Dec 6, 2026 19:00 EST is in the week of Mon Nov 30.
    expect(weekKeyForInstant(Date.UTC(2026, 11, 7, 0, 0), NY)).toBe('2026-11-30');
  });
});

describe('validation', () => {
  it('rejects an unknown timezone', () => {
    expect(() => validateTimeZone('Not/AZone')).toThrow(ValidationError);
    expect(() => resolveLocalTime(2026, 1, 1, 12, 0, 'Not/AZone')).toThrow(ValidationError);
  });

  it('rejects malformed HH:MM values', () => {
    expect(() => parseLocalTime('25:00')).toThrow(ValidationError);
    expect(() => parseLocalTime('7:00')).toThrow(ValidationError);
    expect(() => parseLocalTime('19:60')).toThrow(ValidationError);
    expect(parseLocalTime('07:05')).toEqual({ hour: 7, minute: 5 });
  });
});
