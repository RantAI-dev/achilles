import { useMemo } from 'react';
import type { EventResponse } from '../../api/clients/calendar';
import { achillesConferenceOf, useCalendarEvents, type CalendarWindow } from '../../api/queries/useCalendar';
import { addDays, getTimezoneIana, getTodayIso } from '../../lib/schedule';
import { instantToWallClock, startOfDayInstant, toWireInstant } from '../../lib/zonedTime';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { eventColorOf, type CalendarEventColor } from '../calendar/calendarMappers';

export interface ScheduleEvent {
  id: string;
  title: string;
  /** "10:00–11:00", or "All day". */
  range: string;
  /** "Mon 14 Dec". */
  dateLabel: string;
  /** The start day in the user's timezone, "2026-12-14". */
  date: string;
  /** Organizer and place, for the second line. */
  detail: string;
  color: CalendarEventColor;
  /** Wire instants, for working out what is live, past or next. */
  startAt: string;
  endAt: string;
  isAllDay: boolean;
  /** "10:00", the start on its own for one-line rows. */
  startTime: string;
  /** The Achilles meeting behind the event, when it has one, so Home can offer Join. Null on a cancelled event. */
  meetingId: string | null;
  cancelledAt: string | null;
  cancelledById: string | null;
  cancelledByDisplayName: string | null;
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "Tuesday, 1 December" (long) or "Tue 1 Dec" (short) for a Date read in UTC. */
export function formatDay(d: Date, long: boolean): string {
  const wd = DAYS[d.getUTCDay()];
  const mo = MONTHS[d.getUTCMonth()];
  return long ? `${wd}, ${d.getUTCDate()} ${mo}` : `${wd.slice(0, 3)} ${d.getUTCDate()} ${mo.slice(0, 3)}`;
}

function window(from: string, to: string, tz: string): CalendarWindow {
  const f = startOfDayInstant(from, tz) ?? new Date(`${from}T00:00:00Z`);
  const t = startOfDayInstant(to, tz) ?? new Date(`${to}T00:00:00Z`);
  return { fromAt: toWireInstant(f), toAt: toWireInstant(t) };
}

/**
 * Maps the cancelled-inclusive lists to Home rows. Cancelled events stay visible in the lists,
 * but `next` is the first live event ahead and a cancelled event never carries a meeting to join.
 */
export function buildHomeSchedule(
  todayRaw: readonly EventResponse[],
  aheadRaw: readonly EventResponse[],
  userId: string,
  tz: string,
  today: string
) {
  const map = (e: EventResponse): ScheduleEvent => {
    const start = instantToWallClock(e.startAt, tz);
    const end = instantToWallClock(e.endAt, tz);
    const cancelledAt = e.cancelledAt ?? null;
    return {
      id: e.id,
      title: e.title,
      range: e.isAllDay ? 'All day' : `${start.slice(11, 16)}–${end.slice(11, 16)}`,
      dateLabel: formatDay(new Date(`${start.slice(0, 10)}T00:00:00Z`), false),
      date: start.slice(0, 10),
      detail: [e.organizerDisplayName, e.location || (e.conference ? 'Video call' : 'Meeting')].filter(Boolean).join(' · '),
      color: eventColorOf(e),
      startAt: e.startAt,
      endAt: e.endAt,
      isAllDay: e.isAllDay,
      startTime: e.isAllDay ? 'All day' : start.slice(11, 16),
      meetingId: cancelledAt ? null : (achillesConferenceOf(e.conference)?.meetingId ?? null),
      cancelledAt,
      cancelledById: e.cancelledById ?? null,
      cancelledByDisplayName: e.cancelledByDisplayName ?? null,
    };
  };
  const mine = (list: readonly EventResponse[]): ScheduleEvent[] =>
    list
      .filter((e) => e.attendees.some((a) => a.userId === userId))
      .sort((a, b) => a.startAt.localeCompare(b.startAt))
      .map(map);
  const ahead = mine(aheadRaw);
  const todays = mine(todayRaw);
  return {
    today: todays,
    next: ahead.find((e) => !e.cancelledAt) ?? null,
    upcoming: ahead.slice(0, 5),
    all: [...todays, ...ahead],
    todayIso: today,
    todayLabel: formatDay(new Date(`${today}T00:00:00Z`), true),
    todayShort: formatDay(new Date(`${today}T00:00:00Z`), false),
  };
}

/** The caller's meetings today, and the ones in the following two weeks, cancelled ones included. */
export function useHomeSchedule(userId: string) {
  const tz = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const today = getTodayIso();
  const wins = useMemo(
    () => ({ today: window(today, addDays(today, 1), tz), ahead: window(addDays(today, 1), addDays(today, 15), tz) }),
    [today, tz]
  );
  const { data: todayRaw = [] } = useCalendarEvents(wins.today, { includeCancelled: true });
  const { data: aheadRaw = [] } = useCalendarEvents(wins.ahead, { includeCancelled: true });

  return useMemo(() => buildHomeSchedule(todayRaw, aheadRaw, userId, tz, today), [todayRaw, aheadRaw, tz, userId, today]);
}
