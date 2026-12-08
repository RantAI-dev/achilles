import type { RoomConflictResponse } from '../../api/clients/calendar';
import type { Occurrence } from '../../lib/rrule';
import { formatShortDate } from '../../lib/schedule';
import { instantToWallClock } from '../../lib/zonedTime';
import { formatInstantRange } from './calendarMappers';

/** The one-line room-conflict description shared by the room section, the footer and the preview. */
export function formatRoomConflictLine(conflict: RoomConflictResponse, ianaTimeZone: string): string {
  return `${formatShortDate(instantToWallClock(conflict.startAt, ianaTimeZone).slice(0, 10))} · ${formatInstantRange(conflict.startAt, conflict.endAt, ianaTimeZone)} · Booked by ${conflict.bookedByDisplayName}`;
}

/** The footer summary: the first three conflicts, then how many more remain. */
export function roomConflictSummary(conflicts: readonly RoomConflictResponse[], ianaTimeZone: string): string {
  const shown = conflicts.slice(0, 3).map((c) => formatRoomConflictLine(c, ianaTimeZone));
  const more = conflicts.length - shown.length;
  return `Room conflicts: ${shown.join('; ')}${more > 0 ? `; and ${more} more` : ''}`;
}

/**
 * An occurrence collides when its interval overlaps a booking's. The availability response
 * returns the booking's own start/end, not the occurrence's start, so equality would miss
 * a booking that starts after the occurrence.
 */
export function isConflictedOccurrence(
  occurrence: Occurrence,
  conflicts: readonly RoomConflictResponse[]
): boolean {
  if (!('startAt' in occurrence)) return false;
  const startMs = Date.parse(occurrence.startAt);
  const endMs = Date.parse(occurrence.endAt);
  return conflicts.some((c) => Date.parse(c.startAt) < endMs && startMs < Date.parse(c.endAt));
}
