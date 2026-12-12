import { hourFloatOfWallClock } from './calendarMappers';
import { instantToWallClock } from '../../lib/zonedTime';

export interface CalendarNow {
  /** The date `YYYY-MM-DD` of the instant in the zone: the column the grid counts as today. */
  dateIso: string;
  /** The fractional hour 0..24 of the instant in the zone, so a half-hour zone lands mid-hour. */
  hourFloat: number;
}

/** The wall clock of `instantMs` in the calendar's zone, not the computer's: the grid is drawn in it. */
export function calendarNowInZone(instantMs: number, timeZone: string): CalendarNow {
  const wallClock = instantToWallClock(instantMs, timeZone);
  return { dateIso: wallClock.slice(0, 10), hourFloat: hourFloatOfWallClock(wallClock) };
}
