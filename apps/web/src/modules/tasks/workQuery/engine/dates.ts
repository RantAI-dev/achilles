// Calendar-date helpers. All arithmetic uses UTC civil dates so a YYYY-MM-DD value never shifts
// when the host timezone changes. Inputs are local calendar dates supplied by the caller.

export interface CivilDate {
  y: number;
  m: number;
  d: number;
}

const MS_PER_DAY = 86_400_000;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const RELATIVE_RE = /^([+-])(\d+)([dwmy])$/i;
const MAX_RELATIVE_AMOUNT = 10_000;

export const DATE_FUNCTIONS = new Set([
  'today',
  'startofweek',
  'endofweek',
  'startofmonth',
  'endofmonth',
  'startofday',
  'endofday',
]);

function makeUtcDate(year: number, monthIndex: number, day: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, monthIndex, day);
  date.setUTCHours(0, 0, 0, 0);
  return date;
}

function formatCivilDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function parseIsoDate(value: string): CivilDate | null {
  const match = ISO_DATE_RE.exec(value.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = makeUtcDate(y, m - 1, d);
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    return null;
  }
  return { y, m, d };
}

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** `Dec 13`, with the year only when it is not the year of `today`. */
export function dateLabel(value: string, today: string): string {
  const date = parseIsoDate(value);
  if (!date) return value;
  const label = `${MONTHS[date.m - 1]!.slice(0, 3)} ${date.d}`;
  return value.slice(0, 4) === today.slice(0, 4) ? label : `${label}, ${date.y}`;
}

/** `December 2026` for `2026-12`. */
export function monthLabel(value: string): string {
  const date = parseIsoDate(`${value}-01`);
  return date ? `${MONTHS[date.m - 1]} ${date.y}` : value;
}

export function isIsoDate(value: string): boolean {
  return parseIsoDate(value) !== null;
}

export function isoToEpochDay(value: string): number | null {
  const parts = parseIsoDate(value);
  if (!parts) return null;
  return Math.floor(makeUtcDate(parts.y, parts.m - 1, parts.d).getTime() / MS_PER_DAY);
}

export function epochDayToIso(days: number): string {
  const date = new Date(days * MS_PER_DAY);
  return formatCivilDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

function daysInMonth(year: number, month: number): number {
  return makeUtcDate(year, month, 0).getUTCDate();
}

export function addDaysIso(base: string, deltaDays: number): string | null {
  const days = isoToEpochDay(base);
  if (days === null || !Number.isFinite(deltaDays)) return null;
  return epochDayToIso(days + Math.trunc(deltaDays));
}

export function addMonthsIso(base: string, deltaMonths: number): string | null {
  const parts = parseIsoDate(base);
  if (!parts || !Number.isFinite(deltaMonths)) return null;
  const total = parts.y * 12 + (parts.m - 1) + Math.trunc(deltaMonths);
  const year = Math.floor(total / 12);
  const month = total - year * 12 + 1;
  const day = Math.min(parts.d, daysInMonth(year, month));
  return formatCivilDate(year, month, day);
}

export function addYearsIso(base: string, deltaYears: number): string | null {
  return addMonthsIso(base, deltaYears * 12);
}

export interface RelativeDate {
  sign: 1 | -1;
  amount: number;
  unit: 'd' | 'w' | 'm' | 'y';
}

export function parseRelativeDate(value: string): RelativeDate | null {
  const match = RELATIVE_RE.exec(value.trim());
  if (!match) return null;
  const amount = Number.parseInt(match[2] ?? '', 10);
  if (!Number.isFinite(amount) || amount < 0 || amount > MAX_RELATIVE_AMOUNT) return null;
  return {
    sign: match[1] === '-' ? -1 : 1,
    amount,
    unit: (match[3] ?? 'd').toLowerCase() as RelativeDate['unit'],
  };
}

export function applyRelativeDate(base: string, relative: RelativeDate): string | null {
  const delta = relative.sign * relative.amount;
  if (relative.unit === 'd') return addDaysIso(base, delta);
  if (relative.unit === 'w') return addDaysIso(base, delta * 7);
  if (relative.unit === 'm') return addMonthsIso(base, delta);
  return addYearsIso(base, delta);
}

export function startOfWeekIso(value: string): string | null {
  const parts = parseIsoDate(value);
  if (!parts) return null;
  const date = makeUtcDate(parts.y, parts.m - 1, parts.d);
  const days = Math.floor(date.getTime() / MS_PER_DAY);
  const mondayOffset = (date.getUTCDay() + 6) % 7;
  return epochDayToIso(days - mondayOffset);
}

export function endOfWeekIso(value: string): string | null {
  const start = startOfWeekIso(value);
  return start ? addDaysIso(start, 6) : null;
}

export function startOfMonthIso(value: string): string | null {
  const parts = parseIsoDate(value);
  return parts ? formatCivilDate(parts.y, parts.m, 1) : null;
}

export function endOfMonthIso(value: string): string | null {
  const parts = parseIsoDate(value);
  if (!parts) return null;
  return formatCivilDate(parts.y, parts.m, daysInMonth(parts.y, parts.m));
}

export function resolveDateFunction(name: string, today: string): string | null {
  const lower = name.toLowerCase();
  if (lower === 'today' || lower === 'startofday' || lower === 'endofday') {
    return isIsoDate(today) ? today.trim() : null;
  }
  if (lower === 'startofweek') return startOfWeekIso(today);
  if (lower === 'endofweek') return endOfWeekIso(today);
  if (lower === 'startofmonth') return startOfMonthIso(today);
  if (lower === 'endofmonth') return endOfMonthIso(today);
  return null;
}

export function diffDays(fromIso: string, toIso: string): number | null {
  const from = isoToEpochDay(fromIso);
  const to = isoToEpochDay(toIso);
  if (from === null || to === null) return null;
  return to - from;
}

/** Normalizes a date-only string or an ISO timestamp to its YYYY-MM-DD prefix. */
export function normalizeDateValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (isIsoDate(trimmed)) return trimmed;
  const prefix = /^(\d{4}-\d{2}-\d{2})T/.exec(trimmed);
  return prefix && isIsoDate(prefix[1] ?? '') ? (prefix[1] as string) : null;
}
