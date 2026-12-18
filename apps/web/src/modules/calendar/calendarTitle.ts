import { formatMonthYear, formatShortDate, parseIsoDate } from '../../lib/schedule';
import type { CalendarViewMode } from '../../types/achilles';

const MONTH_LONG = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const MONTH_SHORT = MONTH_LONG.map((m) => m.slice(0, 3));

/** ISO 8601 week number (weeks start on Monday; week 1 holds the year's first Thursday). */
export function isoWeekNumber(iso: string): number {
  const d = parseIsoDate(iso);
  const day = (d.getDay() + 6) % 7;
  const thursday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - day + 3);
  const firstThursday = new Date(thursday.getFullYear(), 0, 4);
  const firstDay = (firstThursday.getDay() + 6) % 7;
  firstThursday.setDate(firstThursday.getDate() - firstDay + 3);
  return 1 + Math.round((thursday.getTime() - firstThursday.getTime()) / (7 * 86_400_000));
}

/** "December 2026", or "Dec 2026 – Jan 2027" / "Nov – Dec 2026" for a week that spans two months. */
function monthSpan(first: string, last: string): string {
  const a = parseIsoDate(first);
  const b = parseIsoDate(last);
  if (a.getMonth() === b.getMonth() && a.getFullYear() === b.getFullYear()) return formatMonthYear(first);
  if (a.getFullYear() === b.getFullYear()) {
    return `${MONTH_SHORT[a.getMonth()]} – ${MONTH_SHORT[b.getMonth()]} ${b.getFullYear()}`;
  }
  return `${MONTH_SHORT[a.getMonth()]} ${a.getFullYear()} – ${MONTH_SHORT[b.getMonth()]} ${b.getFullYear()}`;
}

/** The Calendar page title: the month for Week and Month, the date for Day and Rooms. */
export function calendarTitle(mode: CalendarViewMode, selectedDate: string, weekDates: string[]): string {
  if (mode === 'week' && weekDates.length > 0) return monthSpan(weekDates[0], weekDates[weekDates.length - 1]);
  if (mode === 'month') return formatMonthYear(selectedDate);
  return formatShortDate(selectedDate);
}

/**
 * The ISO week of the week on screen, read from its Thursday, so a Sunday-first week reads the
 * same number whichever of its days is selected.
 */
export function shownWeekNumber(weekDates: string[], selectedDate: string): number {
  const thursday = weekDates.find((d) => parseIsoDate(d).getDay() === 4);
  return isoWeekNumber(thursday ?? selectedDate);
}
