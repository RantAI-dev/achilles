import type { CivilDate, CivilDateTime } from './types';

const MS_PER_DAY = 86_400_000;
const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export const MAX_DATE: CivilDate = { year: 2099, month: 12, day: 31 };

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) return 29;
  return DAYS_IN_MONTH[month];
}

export function isValidDate(year: number, month: number, day: number): boolean {
  if (year < 1 || year > 9999 || month < 1 || month > 12) return false;
  return day >= 1 && day <= daysInMonth(year, month);
}

function parseDigits(s: string, start: number, len: number): number | null {
  let n = 0;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(start + i);
    if (c < 48 || c > 57) return null;
    n = n * 10 + (c - 48);
  }
  return n;
}

/** Parse `YYYY-MM-DD` strictly without Date.UTC roll-over. */
export function parseIsoDate(s: string): CivilDate | null {
  if (s.length !== 10 || s.charCodeAt(4) !== 45 || s.charCodeAt(7) !== 45) return null;
  const year = parseDigits(s, 0, 4);
  const month = parseDigits(s, 5, 2);
  const day = parseDigits(s, 8, 2);
  if (year === null || month === null || day === null) return null;
  if (!isValidDate(year, month, day)) return null;
  return { year, month, day };
}

/** Parse `YYYY-MM-DDTHH:MM:SS` strictly without Date.UTC roll-over. */
export function parseIsoLocalDateTime(s: string): CivilDateTime | null {
  if (
    s.length !== 19 ||
    s.charCodeAt(4) !== 45 ||
    s.charCodeAt(7) !== 45 ||
    s.charCodeAt(10) !== 84 ||
    s.charCodeAt(13) !== 58 ||
    s.charCodeAt(16) !== 58
  ) {
    return null;
  }
  const year = parseDigits(s, 0, 4);
  const month = parseDigits(s, 5, 2);
  const day = parseDigits(s, 8, 2);
  const hour = parseDigits(s, 11, 2);
  const minute = parseDigits(s, 14, 2);
  const second = parseDigits(s, 17, 2);
  if (year === null || month === null || day === null || hour === null || minute === null || second === null) {
    return null;
  }
  if (!isValidDate(year, month, day) || hour > 23 || minute > 59 || second > 59) return null;
  return { year, month, day, hour, minute, second };
}

/** Parse `YYYYMMDD` strictly without Date.UTC roll-over. */
export function parseCompactDate(s: string): CivilDate | null {
  if (s.length !== 8) return null;
  const year = parseDigits(s, 0, 4);
  const month = parseDigits(s, 4, 2);
  const day = parseDigits(s, 6, 2);
  if (year === null || month === null || day === null) return null;
  if (!isValidDate(year, month, day)) return null;
  return { year, month, day };
}

/** Parse `YYYYMMDDTHHMMSSZ` strictly without Date.UTC roll-over. */
export function parseCompactUtcInstant(s: string): number | null {
  if (s.length !== 16 || s.charCodeAt(8) !== 84 || s.charCodeAt(15) !== 90) return null;
  const year = parseDigits(s, 0, 4);
  const month = parseDigits(s, 4, 2);
  const day = parseDigits(s, 6, 2);
  const hour = parseDigits(s, 9, 2);
  const minute = parseDigits(s, 11, 2);
  const second = parseDigits(s, 13, 2);
  if (year === null || month === null || day === null || hour === null || minute === null || second === null) {
    return null;
  }
  if (!isValidDate(year, month, day) || hour > 23 || minute > 59 || second > 59) return null;
  return civilDateTimeToUtcMs({ year, month, day, hour, minute, second });
}

export function toEpochDays(d: CivilDate): number {
  const dt = new Date(0);
  dt.setUTCFullYear(d.year, d.month - 1, d.day);
  dt.setUTCHours(0, 0, 0, 0);
  return Math.floor(dt.getTime() / MS_PER_DAY);
}

export function fromEpochDays(days: number): CivilDate {
  const dt = new Date(days * MS_PER_DAY);
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

export function addDays(d: CivilDate, delta: number): CivilDate {
  return fromEpochDays(toEpochDays(d) + delta);
}

/** ISO weekday: 1 = Monday .. 7 = Sunday. 1970-01-01 (epoch day 0) was Thursday (4). */
export function isoWeekday(d: CivilDate): number {
  const days = toEpochDays(d);
  return (((days + 3) % 7) + 7) % 7 + 1;
}

export function addMonthsClamped(d: CivilDate, months: number): CivilDate {
  const total = d.year * 12 + (d.month - 1) + months;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  const day = Math.min(d.day, daysInMonth(year, month));
  return { year, month, day };
}

export function compareDate(a: CivilDate, b: CivilDate): number {
  if (a.year !== b.year) return a.year - b.year;
  if (a.month !== b.month) return a.month - b.month;
  return a.day - b.day;
}

export function civilDateTimeToUtcMs(dt: CivilDateTime): number {
  return (
    toEpochDays(dt) * MS_PER_DAY +
    ((dt.hour * 60 + dt.minute) * 60 + dt.second) * 1000
  );
}

export function formatIsoDate(d: CivilDate): string {
  return `${String(d.year).padStart(4, '0')}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
}

export function formatIsoInstant(ms: number): string {
  return new Date(ms).toISOString();
}
