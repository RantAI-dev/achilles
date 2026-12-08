import type { CalendarEvent } from '../types/achilles';

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

const MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const MONTHS_LONG = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function parseIsoDate(iso: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((iso ?? '').trim());
  if (!match) {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0, 0);
  }
  const y = Number.parseInt(match[1], 10);
  const m = Number.parseInt(match[2], 10);
  const d = Number.parseInt(match[3], 10);
  return new Date(y, m - 1, d, 12, 0, 0, 0);
}

export function getTodayIso(): string {
  return toIsoDate(new Date());
}

export function addDays(iso: string, delta: number): string {
  const d = parseIsoDate(iso);
  d.setDate(d.getDate() + delta);
  return toIsoDate(d);
}

export function addMonths(iso: string, delta: number): string {
  const d = parseIsoDate(iso);
  const targetDay = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + delta);
  const maxDay = new Date(d.getFullYear(), d.getMonth() + 1, 0, 12, 0, 0, 0).getDate();
  d.setDate(Math.min(targetDay, maxDay));
  return toIsoDate(d);
}

export function getWeekday(iso: string): number {
  return parseIsoDate(iso).getDay();
}

export function getCompatDayIndex(iso: string): number {
  return (getWeekday(iso) + 6) % 7;
}

export function getWeekDates(anchorIso: string, weekStartsOn: 0 | 1 = 1): string[] {
  const weekday = getWeekday(anchorIso);
  const offset = weekStartsOn === 1 ? (weekday + 6) % 7 : weekday;
  const weekStartIso = addDays(anchorIso, -offset);
  return Array.from({ length: 7 }, (_, idx) => addDays(weekStartIso, idx));
}

export interface MonthGridCell {
  iso: string;
  dayNumber: number;
  inCurrentMonth: boolean;
  weekday: number;
}

export function getMonthGridDates(
  year: number,
  monthIndex0: number,
  weekStartsOn: 0 | 1 = 1
): MonthGridCell[] {
  const firstOfMonth = new Date(year, monthIndex0, 1, 12, 0, 0, 0);
  const firstWeekday = firstOfMonth.getDay();
  const leadingDays = weekStartsOn === 1 ? (firstWeekday + 6) % 7 : firstWeekday;
  const daysInMonth = new Date(year, monthIndex0 + 1, 0, 12, 0, 0, 0).getDate();
  const totalCells = Math.max(35, Math.ceil((leadingDays + daysInMonth) / 7) * 7);
  const startIso = addDays(toIsoDate(firstOfMonth), -leadingDays);

  const cells: MonthGridCell[] = [];
  for (let i = 0; i < totalCells; i++) {
    const iso = addDays(startIso, i);
    const d = parseIsoDate(iso);
    cells.push({
      iso,
      dayNumber: d.getDate(),
      inCurrentMonth: d.getFullYear() === year && d.getMonth() === monthIndex0,
      weekday: d.getDay(),
    });
  }
  return cells;
}

export function getHoursRange(workStartHour: number, workEndHour: number): number[] {
  const start = Math.floor(workStartHour);
  const end = Math.ceil(workEndHour);
  const hours: number[] = [];
  for (let h = start; h < end; h++) {
    hours.push(h);
  }
  return hours;
}

export function formatHour(hour: number): string {
  const totalMinutes = Math.round(hour * 60);
  const whole = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return `${String(whole).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

export function getStartTimeOptions(
  workStartHour: number,
  workEndHour: number
): { value: string; label: string }[] {
  const startHalf = Math.round(workStartHour * 2);
  const endHalf = Math.round(workEndHour * 2);
  const options: { value: string; label: string }[] = [];
  for (let half = startHalf; half < endHalf; half++) {
    const h = half / 2;
    options.push({
      value: String(h),
      label: formatHour(h),
    });
  }
  return options;
}

export const DURATION_OPTIONS: { value: string; label: string }[] = [
  { value: '0.5', label: '30 min' },
  { value: '1', label: '1 hour' },
  { value: '1.5', label: '1.5 hours' },
  { value: '2', label: '2 hours' },
];

export function formatDayHeader(iso: string): {
  weekdayShort: string;
  dayNumber: number;
  monthShort: string;
} {
  const d = parseIsoDate(iso);
  return {
    weekdayShort: WEEKDAY_SHORT[d.getDay()],
    dayNumber: d.getDate(),
    monthShort: MONTHS_SHORT[d.getMonth()],
  };
}

export function formatShortDate(iso: string): string {
  const { weekdayShort, dayNumber, monthShort } = formatDayHeader(iso);
  return `${weekdayShort}, ${monthShort} ${dayNumber}`;
}

export function formatMonthYear(iso: string): string {
  const d = parseIsoDate(iso);
  return `${MONTHS_LONG[d.getMonth()]} ${d.getFullYear()}`;
}

export function formatWeekRange(dates: string[]): string {
  if (dates.length === 0) return '';
  const first = parseIsoDate(dates[0]);
  const last = parseIsoDate(dates[dates.length - 1]);
  const fMonth = MONTHS_SHORT[first.getMonth()];
  const lMonth = MONTHS_SHORT[last.getMonth()];
  const fDay = first.getDate();
  const lDay = last.getDate();
  const fYear = first.getFullYear();
  const lYear = last.getFullYear();

  if (fYear !== lYear) {
    return `${fMonth} ${fDay}, ${fYear} – ${lMonth} ${lDay}, ${lYear}`;
  }
  if (first.getMonth() === last.getMonth()) {
    return `${fMonth} ${fDay} – ${lDay}, ${lYear}`;
  }
  return `${fMonth} ${fDay} – ${lMonth} ${lDay}, ${lYear}`;
}

export function formatWorkingDaysLabel(workingDays: number[]): string {
  const unique = Array.from(
    new Set(workingDays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))
  );
  if (unique.length === 0) return 'No working days';
  if (unique.length === 7) return 'Every day';

  const sortedAsc = [...unique].sort((a, b) => a - b);
  const keyAsc = sortedAsc.join(',');
  if (keyAsc === '1,2,3,4,5') return 'Mon–Fri';
  if (keyAsc === '1,2,3,4,5,6') return 'Mon–Sat';
  if (keyAsc === '0,1,2,3,4') return 'Sun–Thu';

  // Check contiguous range in Mon-first order (1..6, 0) or Sun-first order (0..6)
  const monFirst = [...unique].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  const isContiguousMonFirst = monFirst.every(
    (d, i) => i === 0 || ((d + 6) % 7) === ((monFirst[i - 1] + 6) % 7) + 1
  );
  if (isContiguousMonFirst && monFirst.length >= 3) {
    return `${WEEKDAY_SHORT[monFirst[0]]}–${WEEKDAY_SHORT[monFirst[monFirst.length - 1]]}`;
  }

  const isContiguousSunFirst = sortedAsc.every(
    (d, i) => i === 0 || d === sortedAsc[i - 1] + 1
  );
  if (isContiguousSunFirst && sortedAsc.length >= 3) {
    return `${WEEKDAY_SHORT[sortedAsc[0]]}–${WEEKDAY_SHORT[sortedAsc[sortedAsc.length - 1]]}`;
  }

  return monFirst.map((d) => WEEKDAY_SHORT[d]).join(', ');
}

export function clampEventSlot(
  startHour: number,
  durationHours: number,
  workStartHour = 9,
  workEndHour = 18
): { startHour: number; durationHours: number } {
  const safeStart = Number.isFinite(startHour) ? startHour : workStartHour;
  const safeDuration = Number.isFinite(durationHours) ? durationHours : 1;

  const clampedStart = Math.min(
    Math.max(workStartHour, safeStart),
    workEndHour - 0.5
  );
  const maxDuration = workEndHour - clampedStart;
  const clampedDuration = Math.min(Math.max(0.5, safeDuration), maxDuration);

  return {
    startHour: clampedStart,
    durationHours: clampedDuration,
  };
}

export function hasTimeOverlap(
  aStart: number,
  aDur: number,
  bStart: number,
  bDur: number
): boolean {
  return aStart < bStart + bDur && bStart < aStart + aDur;
}

export function getRoomConflicts(
  events: CalendarEvent[],
  roomId: string,
  date: string,
  startHour: number,
  durationHours: number,
  excludeEventId?: string
): CalendarEvent[] {
  if (!roomId || !date) return [];
  return events.filter(
    (ev) =>
      ev.roomId === roomId &&
      ev.date === date &&
      ev.id !== excludeEventId &&
      hasTimeOverlap(startHour, durationHours, ev.startHour, ev.durationHours)
  );
}

export function getDynamicGreeting(date: Date = new Date()): string {
  const hour = date.getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

// ============================================================================
// Temporary compatibility exports for Wave 2 UI files (computed dynamically)
// ============================================================================

export interface WorkDay {
  index: number;
  label: string;
  shortLabel: string;
  date: string;
  dayNumber: number;
  isToday?: boolean;
}

export const WORK_DAY_START_HOUR = 9;
export const WORK_DAY_END_HOUR = 18;
export const WORK_HOURS = getHoursRange(WORK_DAY_START_HOUR, WORK_DAY_END_HOUR);
export const START_TIME_OPTIONS = getStartTimeOptions(WORK_DAY_START_HOUR, WORK_DAY_END_HOUR);

const COMPAT_TODAY_ISO = getTodayIso();
const COMPAT_WORK_WEEK_ISOS = getWeekDates(COMPAT_TODAY_ISO, 1).slice(0, 5);

export const WORK_DAYS: WorkDay[] = COMPAT_WORK_WEEK_ISOS.map((iso, index) => {
  const { weekdayShort, dayNumber, monthShort } = formatDayHeader(iso);
  const dateLabel = `${monthShort} ${dayNumber}`;
  return {
    index,
    label: weekdayShort,
    shortLabel: `${weekdayShort} ${dateLabel}`,
    date: dateLabel,
    dayNumber,
    isToday: iso === COMPAT_TODAY_ISO,
  };
});

const compatTodayIdx = WORK_DAYS.findIndex((d) => d.isToday);
export const TODAY_DAY_INDEX = compatTodayIdx >= 0 ? compatTodayIdx : 0;

export const WORK_WEEK_FULL_RANGE_LABEL = formatWeekRange(COMPAT_WORK_WEEK_ISOS);
export const WORK_WEEK_RANGE_LABEL = WORK_WEEK_FULL_RANGE_LABEL.replace(/,\s*\d{4}$/, '');
export const WORK_WEEK_MONTH_LABEL = formatMonthYear(COMPAT_TODAY_ISO);

// ---------------------------------------------------------------------------
// Timezone configuration (default primary: WIB / GMT+7, optional secondary)
// ---------------------------------------------------------------------------

export type TimezoneId =
  | 'WIB (GMT+7)'
  | 'WITA (GMT+8)'
  | 'WIT (GMT+9)'
  | 'SGT (GMT+8)'
  | 'UTC (GMT+0)'
  | 'PST (GMT-8)';

export type SecondaryTimezoneId = 'none' | TimezoneId;

export const DEFAULT_PRIMARY_TIMEZONE: TimezoneId = 'WIB (GMT+7)';
export const DEFAULT_SECONDARY_TIMEZONE: SecondaryTimezoneId = 'none';

export const TIMEZONE_UTC_OFFSETS: Record<TimezoneId, number> = {
  'WIB (GMT+7)': 7,
  'WITA (GMT+8)': 8,
  'WIT (GMT+9)': 9,
  'SGT (GMT+8)': 8,
  'UTC (GMT+0)': 0,
  'PST (GMT-8)': -8,
};

export const PRIMARY_TIMEZONE_OPTIONS: readonly { value: TimezoneId; label: string }[] = [
  { value: 'WIB (GMT+7)', label: 'WIB (GMT+7)' },
  { value: 'WITA (GMT+8)', label: 'WITA (GMT+8)' },
  { value: 'WIT (GMT+9)', label: 'WIT (GMT+9)' },
  { value: 'SGT (GMT+8)', label: 'SGT (GMT+8)' },
  { value: 'UTC (GMT+0)', label: 'UTC (GMT+0)' },
  { value: 'PST (GMT-8)', label: 'PST (GMT-8)' },
];

export const TIMEZONE_IANA_NAMES: Record<TimezoneId, string> = {
  'WIB (GMT+7)': 'Asia/Jakarta',
  'WITA (GMT+8)': 'Asia/Makassar',
  'WIT (GMT+9)': 'Asia/Jayapura',
  'SGT (GMT+8)': 'Asia/Singapore',
  'UTC (GMT+0)': 'UTC',
  'PST (GMT-8)': 'America/Los_Angeles',
};

export function getTimezoneIana(tz: TimezoneId): string {
  return TIMEZONE_IANA_NAMES[tz];
}

export function getSecondaryTimezoneChoices(
  primaryTimezone: TimezoneId
): { value: TimezoneId; label: string }[] {
  return PRIMARY_TIMEZONE_OPTIONS.filter((opt) => opt.value !== primaryTimezone);
}

export function getTimezoneShortLabel(tz: TimezoneId): string {
  return tz.split(' ')[0];
}

export function getTimezoneGmtLabel(tz: TimezoneId): string {
  const offset = TIMEZONE_UTC_OFFSETS[tz];
  return offset >= 0 ? `GMT+${offset}` : `GMT${offset}`;
}


