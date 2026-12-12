import type { EventResponse } from '../../api/clients/calendar';
import { achillesConferenceOf } from '../../api/queries/useCalendar';
import { instantToWallClock } from '../../lib/zonedTime';

export interface HomeTodayEvent {
  id: string;
  title: string;
  location: string;
  startHour: number;
  meetingId: string | undefined;
}

/**
 * The Home rail's today list, live only: it reads the default (non-inclusive) events query, and
 * filters cancelled rows out here too so this list alone never offers Join for a cancelled
 * event; the schedule widget still shows one behind a running meeting.
 */
export function todayEventsOf(events: readonly EventResponse[], userId: string, tz: string): HomeTodayEvent[] {
  return events
    .filter((e) => !e.cancelledAt && e.attendees.some((a) => a.userId === userId))
    .slice(0, 4)
    .map((e) => {
      const wall = e.isAllDay ? null : instantToWallClock(e.startAt, tz);
      const hh = wall ? Number(wall.slice(11, 13)) || 0 : 0;
      const mm = wall ? Number(wall.slice(14, 16)) || 0 : 0;
      return {
        id: e.id,
        title: e.title,
        location: e.location,
        startHour: hh + mm / 60,
        meetingId: achillesConferenceOf(e.conference)?.meetingId,
      };
    });
}
