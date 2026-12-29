// The time line of a busy block. Kept apart from the popover so plain tests load no components.
import { addDays, formatDayHeader, formatShortDate } from '../../lib/schedule';
import { instantToWallClock } from '../../lib/zonedTime';
import { formatInstantRange, type CalendarBusyBlock } from './calendarMappers';

/**
 * The time of a block that starts on `startDate`: "09:00–09:30"; one that ends at midnight "23:00–24:00";
 * the next day once, "22:00 – Thu 02:00"; anything longer with its end date, "14:00 – Mon, Dec 28 14:00".
 */
export function spanAfterDay(startAt: string, endAt: string, startDate: string, timeZone: string): string {
  const endDate = instantToWallClock(endAt, timeZone).slice(0, 10);
  const range = formatInstantRange(startAt, endAt, timeZone);
  if (endDate === startDate) return range;
  const [start, end] = range.split('–');
  if (endDate === addDays(startDate, 1) && end === '00:00') return `${start}–24:00`;
  if (endDate === addDays(startDate, 1)) return `${start} – ${formatDayHeader(endDate).weekdayShort} ${end}`;
  return `${start} – ${formatShortDate(endDate)} ${end}`;
}

/** "Wed, Dec 16 · 09:00–09:30", with the span rules of `spanAfterDay`. */
export function busyWhenLabel(busy: CalendarBusyBlock, timeZone: string): string {
  return `${formatShortDate(busy.date)} · ${spanAfterDay(busy.startAt, busy.endAt, busy.date, timeZone)}`;
}
