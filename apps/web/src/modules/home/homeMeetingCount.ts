import type { MeetingResponse } from '../../api/clients/meetings';
import { instantToWallClock } from '../../lib/zonedTime';
import type { ScheduleEvent } from './useHomeSchedule';

/** The meeting fields the header count reads; the meetings list query already returns all of them. */
export type HomeMeetingRow = Pick<
  MeetingResponse,
  'id' | 'kind' | 'status' | 'startedAt' | 'endedAt' | 'calendarEventId'
>;

/** True when the meeting ran on `todayIso` in `timeZone`: it started that day, or it was still running into it. */
function ranOn(meeting: HomeMeetingRow, todayIso: string, timeZone: string): boolean {
  if (meeting.startedAt === null) return false;
  const startDate = instantToWallClock(meeting.startedAt, timeZone).slice(0, 10);
  if (startDate === todayIso) return true;
  if (startDate > todayIso) return false;
  if (meeting.status === 'live') return true;
  return (
    meeting.endedAt !== null && instantToWallClock(meeting.endedAt, timeZone).slice(0, 10) === todayIso
  );
}

/**
 * The Home header's meeting count for today: the caller's non-cancelled events today, plus meetings
 * from the list query that no counted event already carries. A scheduled meeting counts only while
 * live (its event carries the count before and after the call, and a cancelled event's meeting drops
 * out when it ends). An ad hoc meeting — one with no calendar event — counts when it ran today,
 * live or ended, so an instant meeting stays counted after it ends. Calls never count, and a
 * meeting that never started never counts. `meetings` is the caller's own list: the server and the
 * demo both return only meetings the caller participates in, ended ones included.
 */
export function homeMeetingsTodayCount(
  today: readonly ScheduleEvent[],
  meetings: readonly HomeMeetingRow[] | null | undefined,
  todayIso: string,
  timeZone: string
): number {
  const scheduled = today.filter((e) => !e.cancelledAt);
  const carried = new Set(scheduled.map((e) => e.meetingId).filter((id) => id !== null));
  const extra = new Set<string>();
  for (const meeting of meetings ?? []) {
    if (carried.has(meeting.id) || meeting.kind === 'call') continue;
    const counts =
      meeting.calendarEventId === null
        ? ranOn(meeting, todayIso, timeZone)
        : meeting.status === 'live';
    if (counts) extra.add(meeting.id);
  }
  return scheduled.length + extra.size;
}
