import { instantToWallClock, toWireInstant, wallClockToInstant } from '../../lib/zonedTime';
import { formatInstantRange } from './calendarMappers';

/** "Tue 6 Jan, 09:00–10:00" in the viewer's zone: the line an attendee's proposal shows. */
export function formatProposedRange(startAt: string, endAt: string, viewerTimeZone: string): string {
  const at = new Date(startAt);
  // Each part is formatted alone: the en-GB date format puts a comma after the weekday.
  const part = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('en-GB', { ...options, timeZone: viewerTimeZone }).format(at);
  const day = `${part({ weekday: 'short' })} ${part({ day: 'numeric' })} ${part({ month: 'short' })}`;
  return `${day}, ${formatInstantRange(startAt, endAt, viewerTimeZone)}`;
}

/** A proposal's start as the `startLocal` wall clock a PATCH sends, in the event's own zone. */
export function wallClockOfInstant(instant: string, eventTimeZone: string): string {
  return instantToWallClock(instant, eventTimeZone);
}

/**
 * The two instants a date and two `HH:MM` times name in `timeZone`. Null when a time does not parse
 * or the end is not after the start.
 */
export function instantRangeOf(
  date: string,
  startHm: string,
  endHm: string,
  timeZone: string
): { startAt: string; endAt: string } | null {
  const start = wallClockToInstant(`${date}T${startHm}:00`, timeZone);
  const end = wallClockToInstant(`${date}T${endHm}:00`, timeZone);
  if (!start || !end || end.getTime() <= start.getTime()) return null;
  return { startAt: toWireInstant(start), endAt: toWireInstant(end) };
}
