import { parseWallClock, startOfDayInstant, toWireInstant, wallClockToInstant } from '../lib/zonedTime';
import { isValidTimeZone } from './handlers/directoryValidate';

export const MIN_EVENT_YEAR = 2000;
export const MAX_EVENT_YEAR = 2099;
export const MAX_DURATION_MINUTES = 10_080;
export const MAX_ALL_DAY_SPAN_DAYS = 365;
export const MAX_WINDOW_MS = 93 * 86_400_000;
export const DEFAULT_TIME_ZONE = 'Asia/Jakarta';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/i;

/**
 * Parses a strict `YYYY-MM-DD` calendar date (year `0001..=9999`, real calendar day).
 * Returns `{ year, month, day, dayIndex }` where `dayIndex` is UTC days since epoch.
 */
export function parseStrictDate(
  raw: string,
  options?: { minYear?: number; maxYear?: number }
): { year: number; month: number; day: number; dayIndex: number } | null {
  const m = DATE_RE.exec(raw);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const minYear = options?.minYear ?? 1;
  const maxYear = options?.maxYear ?? 9999;
  if (year < minYear || year > maxYear || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return { year, month, day, dayIndex: Math.floor(ms / 86_400_000) };
}

/** Adds `days` days to a `YYYY-MM-DD` date string. */
export function addDaysToDate(dateStr: string, days: number): string {
  const parsed = parseStrictDate(dateStr);
  if (!parsed) throw new RangeError(`Invalid date: ${dateStr}`);
  const d = new Date((parsed.dayIndex + days) * 86_400_000);
  return d.toISOString().slice(0, 10);
}

/**
 * Parses a `YYYY-MM-DDTHH:MM:SS` wall clock in years `2000..=2099`.
 * Requires exact 19-char format with seconds.
 */
export function parseEventWallClock(raw: string): string | null {
  if (raw.length !== 19) return null;
  const ms = parseWallClock(raw);
  if (ms === null) return null;
  const year = new Date(ms).getUTCFullYear();
  if (year < MIN_EVENT_YEAR || year > MAX_EVENT_YEAR) return null;
  return raw;
}

/**
 * Resolves a wall clock + allowlisted time zone + duration into `{ startAt, endAt, startAtMs, endAtMs }`.
 */
export function resolveTimedSlot(
  startLocal: string,
  timeZone: string,
  durationMinutes: number
): { startAt: string; endAt: string; startAtMs: number; endAtMs: number } | null {
  if (!isValidTimeZone(timeZone)) return null;
  const start = wallClockToInstant(startLocal, timeZone);
  if (!start) return null;
  const startAtMs = start.getTime();
  const endAtMs = startAtMs + durationMinutes * 60_000;
  return {
    startAt: toWireInstant(start),
    endAt: toWireInstant(new Date(endAtMs)),
    startAtMs,
    endAtMs,
  };
}

/**
 * Projects an inclusive all-day range `[startOn, endOn]` into `[startAt, endAt)` in `timeZone`.
 */
export function projectAllDayRange(
  startOn: string,
  endOn: string,
  timeZone: string
): { startAt: string; endAt: string; startAtMs: number; endAtMs: number } | null {
  const zone = isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const start = startOfDayInstant(startOn, zone);
  const nextDay = addDaysToDate(endOn, 1);
  const end = startOfDayInstant(nextDay, zone);
  if (!start || !end) return null;
  return {
    startAt: toWireInstant(start),
    endAt: toWireInstant(end),
    startAtMs: start.getTime(),
    endAtMs: end.getTime(),
  };
}

/** Parses an RFC 3339 timestamp string into epoch milliseconds, or null if invalid. */
export function parseRfc3339Instant(raw: string): number | null {
  const m = RFC3339_RE.exec(raw);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const min = Number(m[5]);
  const sec = Number(m[6]);
  const frac = m[7] ?? '';
  const offset = m[8];
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) {
    return null;
  }
  const dateCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    dateCheck.getUTCFullYear() !== year ||
    dateCheck.getUTCMonth() !== month - 1 ||
    dateCheck.getUTCDate() !== day
  ) {
    return null;
  }
  const msPart = frac ? Number(frac.padEnd(3, '0').slice(0, 3)) : 0;
  let offsetMin = 0;
  if (offset.toUpperCase() !== 'Z') {
    const sign = offset[0] === '-' ? -1 : 1;
    const oh = Number(offset.slice(1, 3));
    const om = Number(offset.slice(4, 6));
    if (oh > 23 || om > 59) return null;
    offsetMin = sign * (oh * 60 + om);
  }
  return Date.UTC(year, month - 1, day, hour, min, sec, msPart) - offsetMin * 60_000;
}

/** True when two half-open intervals `[aStart, aEnd)` and `[bStart, bEnd)` overlap. */
export function intervalsOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}
