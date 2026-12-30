import { useEffect, useMemo, useState } from 'react';
import type { EventResponse } from '../../../api/clients/calendar';
import type { MeetingResponse } from '../../../api/clients/meetings';
import { achillesConferenceOf, useCalendarEvents, type CalendarWindow } from '../../../api/queries/useCalendar';
import { addDays, formatShortDate, getTimezoneIana } from '../../../lib/schedule';
import { instantToWallClock, startOfDayInstant, toWireInstant } from '../../../lib/zonedTime';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { formatInstantRange } from '../../calendar/calendarMappers';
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

/**
 * The meeting an event belongs to: its Achilles link, else the meeting that names it. A series row
 * that says `conference: null` or names another provider has left the series meeting, so only a row
 * with no conference field at all falls back to its series.
 */
function occurrencesByMeeting(meetings: readonly MeetingResponse[], events: readonly EventResponse[]): Map<string, EventResponse[]> {
  const byEventId = new Map(meetings.filter((m) => m.calendarEventId).map((m) => [m.calendarEventId as string, m.id]));
  const out = new Map<string, EventResponse[]>();
  for (const ev of events) {
    if (ev.cancelledAt || ev.isAllDay) continue;
    const id =
      achillesConferenceOf(ev.conference)?.meetingId ??
      byEventId.get(ev.id) ??
      (ev.seriesId && ev.conference === undefined ? byEventId.get(ev.seriesId) : undefined);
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
 * while it is live or its occurrence is running. Only the server's lifecycle makes it Past: one whose
 * occurrences in the window have all ended, but that the server still calls upcoming, has no date.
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
    else if (presentation.closed !== null || presentation.label === 'Past') past.push(item);
    else if (!event || Date.parse(event.endAt) <= nowMs) rooms.push({ meeting });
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

/** The next start or end of an occurrence after `nowMs`, when the groups change; null when none is left. */
export function nextChangeAt(meetings: readonly MeetingResponse[], events: readonly EventResponse[], nowMs: number): number | null {
  let next: number | null = null;
  for (const list of occurrencesByMeeting(meetings, events).values()) {
    for (const ev of list) {
      for (const at of [Date.parse(ev.startAt), Date.parse(ev.endAt)]) if (at > nowMs && (next === null || at < next)) next = at;
    }
  }
  return next;
}

/**
 * The events windows the list reads. The server allows 93 days a query, so the list asks twice: two
 * weeks back to the rest of that limit ahead, and the three weeks before for Past and expired links.
 */
export function scheduleWindows(todayIso: string, timeZone: string): { ahead: CalendarWindow; back: CalendarWindow } {
  const at = (days: number) => toWireInstant(startOfDayInstant(addDays(todayIso, days), timeZone) ?? new Date());
  return { ahead: { fromAt: at(-14), toAt: at(78) }, back: { fromAt: at(-35), toAt: at(-14) } };
}

/** Counts the starts and ends of occurrences as they pass, so a memo keyed on it regroups then. */
export function useOccurrenceBoundary(meetings: readonly MeetingResponse[], events: readonly EventResponse[]): number {
  const [boundary, setBoundary] = useState(0);
  useEffect(() => {
    const at = nextChangeAt(meetings, events, Date.now());
    if (at === null) return;
    // setTimeout holds at most about 24.8 days; a later change re-arms on the next pass.
    const timer = setTimeout(() => setBoundary((n) => n + 1), Math.min(at - Date.now() + 50, 2_147_000_000));
    return () => clearTimeout(timer);
  }, [meetings, events, boundary]);
  return boundary;
}

export function useMeetingGroups(meetings: readonly MeetingResponse[], enabled: boolean): MeetingGroup[] {
  const timeZone = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const todayIso = useCalendarTodayIso(timeZone);
  const windows = useMemo(() => scheduleWindows(todayIso, timeZone), [todayIso, timeZone]);
  const { data: ahead } = useCalendarEvents(windows.ahead, { enabled });
  const { data: back } = useCalendarEvents(windows.back, { enabled });
  // An event across the -14 day line comes back in both; keep one copy.
  const events = useMemo(() => {
    const seen = new Set<string>();
    return [...(back ?? []), ...(ahead ?? [])].filter((ev) => {
      const key = `${ev.id} ${ev.startAt}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [ahead, back]);
  // Regrouped when the list, the events or the day change, and when an occurrence starts or ends.
  const boundary = useOccurrenceBoundary(meetings, events);
  return useMemo(
    () => groupMeetings(meetings, events, Date.now(), timeZone),
    // `boundary` is not read inside; it only marks that an occurrence started or ended.
    [meetings, events, timeZone, todayIso, boundary]
  );
}

/** "Today · 10:00–10:45" for an occurrence; a day past the coming week reads by its date. */
export function formatOccurrence(event: EventResponse, nowMs: number, timeZone: string): string {
  const todayIso = instantToWallClock(nowMs, timeZone).slice(0, 10);
  const day = instantToWallClock(event.startAt, timeZone).slice(0, 10);
  const label = day < todayIso ? formatShortDate(day) : dayLabel(day, todayIso);
  return `${label} · ${formatInstantRange(event.startAt, event.endAt, timeZone)}`;
}

/** The occurrence the list shows for one meeting, from the same events query as the list. */
export function useMeetingOccurrence(meeting: MeetingResponse | undefined): EventResponse | undefined {
  const list = useMemo(() => (meeting ? [meeting] : []), [meeting]);
  return useMeetingGroups(list, meeting !== undefined)[0]?.items[0]?.event;
}
