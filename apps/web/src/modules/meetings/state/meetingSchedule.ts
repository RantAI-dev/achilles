import { useMemo } from 'react';
import type { EventResponse } from '../../../api/clients/calendar';
import type { MeetingResponse } from '../../../api/clients/meetings';
import { achillesConferenceOf, useCalendarEvents } from '../../../api/queries/useCalendar';
import { addDays, formatShortDate, getTimezoneIana } from '../../../lib/schedule';
import { instantToWallClock, startOfDayInstant, toWireInstant } from '../../../lib/zonedTime';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { useCalendarTodayIso } from '../../calendar/useCalendarTodayIso';
import { describeMeeting } from './meetingPresentation';

export interface ScheduledMeeting {
  meeting: MeetingResponse;
  /** The occurrence the list shows: the next one that has not ended, else the latest. */
  event?: EventResponse;
}

export interface MeetingGroup {
  key: string;
  label: string;
  items: ScheduledMeeting[];
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** The meeting an event belongs to: its Achilles link, else the meeting that names it. */
function occurrencesByMeeting(meetings: readonly MeetingResponse[], events: readonly EventResponse[]): Map<string, EventResponse[]> {
  const byEventId = new Map(meetings.filter((m) => m.calendarEventId).map((m) => [m.calendarEventId as string, m.id]));
  const out = new Map<string, EventResponse[]>();
  for (const ev of events) {
    if (ev.cancelledAt || ev.isAllDay) continue;
    const id = achillesConferenceOf(ev.conference)?.meetingId ?? byEventId.get(ev.id) ?? (ev.seriesId ? byEventId.get(ev.seriesId) : undefined);
    if (!id) continue;
    const list = out.get(id) ?? [];
    list.push(ev);
    out.set(id, list);
  }
  return out;
}

function pickOccurrence(events: EventResponse[] | undefined, nowMs: number): EventResponse | undefined {
  if (!events?.length) return undefined;
  const sorted = [...events].sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  return sorted.find((ev) => Date.parse(ev.endAt) > nowMs) ?? sorted[sorted.length - 1];
}

function dayLabel(day: string, todayIso: string): string {
  if (day === todayIso) return 'Today';
  if (day === addDays(todayIso, 1)) return 'Tomorrow';
  const date = new Date(`${day}T12:00:00Z`);
  // A day within the coming week reads by its name; later ones by their date.
  return day <= addDays(todayIso, 6) ? WEEKDAYS[date.getUTCDay()] : formatShortDate(day);
}

/**
 * Splits the list into Now, one group per upcoming day, Rooms (no time) and Past. A meeting is Now
 * while it is live or its occurrence is running; Past once it is closed or the server calls it past.
 */
export function groupMeetings(
  meetings: readonly MeetingResponse[],
  events: readonly EventResponse[],
  nowMs: number,
  timeZone: string
): MeetingGroup[] {
  const todayIso = instantToWallClock(nowMs, timeZone).slice(0, 10);
  const occurrences = occurrencesByMeeting(meetings, events);
  const now: ScheduledMeeting[] = [];
  const rooms: ScheduledMeeting[] = [];
  const past: ScheduledMeeting[] = [];
  const days = new Map<string, ScheduledMeeting[]>();
  for (const meeting of meetings) {
    const event = pickOccurrence(occurrences.get(meeting.id), nowMs);
    const item = { meeting, event };
    const presentation = describeMeeting(meeting);
    const running = event !== undefined && Date.parse(event.startAt) <= nowMs && Date.parse(event.endAt) > nowMs;
    if (meeting.status === 'live' || (running && presentation.closed === null)) now.push(item);
    else if (presentation.closed !== null || presentation.label === 'Past' || (event && Date.parse(event.endAt) <= nowMs)) past.push(item);
    else if (!event) rooms.push(item);
    else {
      const day = instantToWallClock(event.startAt, timeZone).slice(0, 10);
      days.set(day, [...(days.get(day) ?? []), item]);
    }
  }
  const byStart = (a: ScheduledMeeting, b: ScheduledMeeting) =>
    Date.parse(a.event?.startAt ?? a.meeting.createdAt) - Date.parse(b.event?.startAt ?? b.meeting.createdAt);
  const groups: MeetingGroup[] = [];
  if (now.length) groups.push({ key: 'now', label: 'Now', items: now.sort(byStart) });
  for (const day of [...days.keys()].sort()) {
    groups.push({ key: day, label: dayLabel(day, todayIso), items: days.get(day)!.sort(byStart) });
  }
  if (rooms.length) groups.push({ key: 'rooms', label: 'Rooms', items: rooms.sort(byStart) });
  if (past.length) groups.push({ key: 'past', label: 'Past', items: past.sort(byStart).reverse() });
  return groups;
}

/** The events window the list reads: two weeks back for Past, the rest of the server's limit ahead. */
export function scheduleWindow(todayIso: string, timeZone: string): { fromAt: string; toAt: string } {
  const from = startOfDayInstant(addDays(todayIso, -14), timeZone) ?? new Date();
  const to = startOfDayInstant(addDays(todayIso, 78), timeZone) ?? new Date();
  return { fromAt: toWireInstant(from), toAt: toWireInstant(to) };
}

export function useMeetingGroups(meetings: readonly MeetingResponse[], enabled: boolean): MeetingGroup[] {
  const timeZone = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const todayIso = useCalendarTodayIso(timeZone);
  const window = useMemo(() => scheduleWindow(todayIso, timeZone), [todayIso, timeZone]);
  const { data: events = [] } = useCalendarEvents(window, { enabled });
  // Regrouped when the list, the events or the day change, not on every tick of the clock.
  return useMemo(() => groupMeetings(meetings, events, Date.now(), timeZone), [meetings, events, timeZone, todayIso]);
}
