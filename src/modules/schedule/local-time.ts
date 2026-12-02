import { ValidationError } from '../../core/errors.js';

/**
 * Timezone-aware wall-clock math using only `Intl` (no extra dependency).
 *
 * All times are stored as UTC epoch milliseconds; the guild timezone
 * (setting `timezone`, default America/New_York) is applied only when a
 * wall time is resolved or displayed. DST behaviour is specified by the
 * Phase 1 plan (P1-29):
 * - a local time that does not exist (spring-forward gap) shifts forward
 *   by the gap and the caller is told it shifted, so the shift can be
 *   recorded on the instance note;
 * - a local time that occurs twice (fall-back fold) resolves to the FIRST
 *   occurrence.
 */

export interface LocalDateParts {
  year: number;
  month: number; // 1–12
  day: number;
  hour: number;
  minute: number;
  /** 0 = Sunday, matching the schedule_slots weekday CHECK. */
  weekday: number;
}

export interface ResolvedLocalTime {
  utcMs: number;
  shifted: boolean;
  /** Minutes shifted forward when the requested wall time did not exist. */
  shiftMinutes: number;
}

const WEEKDAY_SHORT: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached !== undefined) return cached;
  let created: Intl.DateTimeFormat;
  try {
    created = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      weekday: 'short',
    });
  } catch {
    throw new ValidationError(
      `Unknown timezone: "${timeZone}". Use an IANA timezone name such as America/New_York.`,
    );
  }
  formatterCache.set(timeZone, created);
  return created;
}

/** Throws ValidationError for an unknown IANA timezone name. */
export function validateTimeZone(timeZone: string): void {
  formatter(timeZone);
}

export function partsInZone(utcMs: number, timeZone: string): LocalDateParts {
  const parts = formatter(timeZone).formatToParts(new Date(utcMs));
  const byType = new Map(parts.map((part) => [part.type, part.value]));
  const weekday = WEEKDAY_SHORT[byType.get('weekday') ?? ''] ?? 0;
  return {
    year: Number(byType.get('year')),
    month: Number(byType.get('month')),
    day: Number(byType.get('day')),
    hour: Number(byType.get('hour')),
    minute: Number(byType.get('minute')),
    weekday,
  };
}

/** UTC offset (ms) of the zone at the given instant: wall-as-UTC minus instant. */
function offsetMs(timeZone: string, utcMs: number): number {
  const parts = partsInZone(utcMs, timeZone);
  const wallAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  return wallAsUtc - utcMs;
}

function sameWallTime(
  a: { year: number; month: number; day: number; hour: number; minute: number },
  b: { year: number; month: number; day: number; hour: number; minute: number },
): boolean {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute
  );
}

/**
 * Resolve a wall time on a local date to UTC epoch ms. Gap: the requested
 * time does not exist, so it shifts forward by the gap (shifted: true).
 * Fold: the first occurrence is returned.
 */
export function resolveLocalTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): ResolvedLocalTime {
  const requested = { year, month, day, hour, minute };
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  // Fixed-point iteration: the offset at the guess instant (read as UTC)
  // can be the pre-transition offset when the target instant is past a
  // transition, so re-derive the candidate from its own offset until it
  // stops moving. A normal or fold time converges; a gap time oscillates
  // between the two offsets and never converges.
  const seen = new Set<number>();
  let candidate = guess - offsetMs(timeZone, guess);
  seen.add(candidate);
  for (let i = 0; i < 4; i++) {
    const next = guess - offsetMs(timeZone, candidate);
    if (next === candidate) break;
    candidate = next;
    seen.add(candidate);
  }
  if (sameWallTime(partsInZone(candidate, timeZone), requested)) {
    return { utcMs: candidate, shifted: false, shiftMinutes: 0 };
  }
  // Gap: the requested wall time does not exist. The gap is the spread
  // between the offsets of the oscillating candidates; shift the request
  // forward by exactly that and resolve the shifted time.
  const offsets = [...seen].map((instant) => offsetMs(timeZone, instant));
  const gapMinutes = Math.round((Math.max(...offsets) - Math.min(...offsets)) / 60000);
  if (gapMinutes <= 0) {
    throw new ValidationError(
      `Cannot resolve ${year}-${month}-${day} ${hour}:${minute} in timezone "${timeZone}".`,
    );
  }
  const shifted = new Date(guess + gapMinutes * 60000);
  const retry = resolveLocalTime(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth() + 1,
    shifted.getUTCDate(),
    shifted.getUTCHours(),
    shifted.getUTCMinutes(),
    timeZone,
  );
  if (retry.shifted) {
    throw new ValidationError(
      `Cannot resolve ${year}-${month}-${day} ${hour}:${minute} in timezone "${timeZone}".`,
    );
  }
  return { utcMs: retry.utcMs, shifted: true, shiftMinutes: gapMinutes };
}

/** Parse an `HH:MM` (24-hour) string. Throws ValidationError when malformed. */
export function parseLocalTime(value: string): { hour: number; minute: number } {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (match === null) {
    throw new ValidationError(`Time "${value}" must be HH:MM (24-hour).`);
  }
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export interface NextOccurrence {
  utcMs: number;
  shifted: boolean;
  shiftMinutes: number;
  year: number;
  month: number;
  day: number;
}

/**
 * The next occurrence of a weekly slot (weekday 0 = Sunday, `HH:MM`) strictly
 * after `fromUtcMs`, resolved in the guild timezone.
 */
export function nextOccurrence(
  weekday: number,
  localTime: string,
  timeZone: string,
  fromUtcMs: number,
): NextOccurrence {
  const { hour, minute } = parseLocalTime(localTime);
  const from = partsInZone(fromUtcMs, timeZone);
  const fromDayUtc = Date.UTC(from.year, from.month - 1, from.day);
  for (let dayOffset = 0; dayOffset <= 7; dayOffset += 1) {
    const day = new Date(fromDayUtc + dayOffset * 86400000);
    const dayWeekday = (from.weekday + dayOffset) % 7;
    if (dayWeekday !== weekday) continue;
    const resolved = resolveLocalTime(
      day.getUTCFullYear(),
      day.getUTCMonth() + 1,
      day.getUTCDate(),
      hour,
      minute,
      timeZone,
    );
    if (resolved.utcMs > fromUtcMs) {
      return {
        utcMs: resolved.utcMs,
        shifted: resolved.shifted,
        shiftMinutes: resolved.shiftMinutes,
        year: day.getUTCFullYear(),
        month: day.getUTCMonth() + 1,
        day: day.getUTCDate(),
      };
    }
  }
  throw new ValidationError(
    `No occurrence of weekday ${weekday} at ${localTime} found in the next 8 days.`,
  );
}

/**
 * Stable week key for a local date: the ISO-week Monday, as YYYY-MM-DD in
 * the guild timezone. One instance per slot per week (P1-29) is enforced by
 * comparing this key, so a timezone change can never create a second
 * instance for a week that already has one.
 */
export function weekKeyForLocalDate(
  year: number,
  month: number,
  day: number,
  weekday: number,
): string {
  const daysBack = (weekday + 6) % 7; // Monday = 0 days back
  const monday = new Date(Date.UTC(year, month - 1, day) - daysBack * 86400000);
  const y = monday.getUTCFullYear();
  const m = String(monday.getUTCMonth() + 1).padStart(2, '0');
  const d = String(monday.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Week key of the local date containing the given instant. */
export function weekKeyForInstant(utcMs: number, timeZone: string): string {
  const parts = partsInZone(utcMs, timeZone);
  return weekKeyForLocalDate(parts.year, parts.month, parts.day, parts.weekday);
}

/**
 * UTC bounds of the local week (Monday 00:00 to next Monday 00:00)
 * containing the given instant. Used by the one-instance-per-week rule.
 */
export function weekBoundsUtcMs(
  utcMs: number,
  timeZone: string,
): { startUtcMs: number; endUtcMs: number } {
  const [wy, wm, wd] = weekKeyForInstant(utcMs, timeZone).split('-').map(Number);
  if (wy === undefined || wm === undefined || wd === undefined) {
    throw new ValidationError(`Cannot determine the local week of ${utcMs}.`);
  }
  const startUtcMs = resolveLocalTime(wy, wm, wd, 0, 0, timeZone).utcMs;
  const endDate = new Date(Date.UTC(wy, wm - 1, wd) + 7 * 86400000);
  const endUtcMs = resolveLocalTime(
    endDate.getUTCFullYear(),
    endDate.getUTCMonth() + 1,
    endDate.getUTCDate(),
    0,
    0,
    timeZone,
  ).utcMs;
  return { startUtcMs, endUtcMs };
}
