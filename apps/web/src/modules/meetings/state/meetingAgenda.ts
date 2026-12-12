import { useMemo } from 'react';
import { MAX_WINDOW_DAYS } from '../../../api/clients/calendar';
import type { EventResponse } from '../../../api/clients/calendar';
import type { MeetingDetail } from '../../../api/clients/meetings';
import { achillesConferenceOf, useCalendarEvent, useCalendarEvents } from '../../../api/queries/useCalendar';
import { addDays, getTimezoneIana, getTodayIso } from '../../../lib/schedule';
import { startOfDayInstant, toWireInstant } from '../../../lib/zonedTime';
import { useCalendarUiStore } from '../../../store/calendarUiStore';

/**
 * The fallback events window: at most `MAX_WINDOW_DAYS` (the server's limit) around today,
 * however old the meeting or its series is. A series created long ago still has a live
 * occurrence near today for the caller the fallback serves.
 */
export function agendaFallbackWindow(
  todayIso: string,
  timeZone: string
): { fromAt: string; toAt: string } {
  const beforeDays = Math.floor(MAX_WINDOW_DAYS / 2);
  const fromDay = addDays(todayIso, -beforeDays);
  const toDay = addDays(todayIso, MAX_WINDOW_DAYS - beforeDays);
  return {
    fromAt: toWireInstant(startOfDayInstant(fromDay, timeZone) ?? new Date()),
    toAt: toWireInstant(startOfDayInstant(toDay, timeZone) ?? new Date()),
  };
}

/**
 * The calendar event behind a meeting as the caller can see it: the linked event itself when
 * the caller may read it; otherwise, when the linked event is not visible (a caller invited to
 * one occurrence of the series, not to the master), the visible occurrence from the event list
 * whose conference names this meeting.
 */
export function useVisibleMeetingEvent(meeting: MeetingDetail | undefined): EventResponse | undefined {
  const timeZone = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const linkedEventId = meeting?.calendarEventId ?? null;
  const window = useMemo(() => agendaFallbackWindow(getTodayIso(), timeZone), [timeZone]);

  const linked = useCalendarEvent(linkedEventId, { enabled: meeting !== undefined });
  const fallbackEnabled =
    meeting !== undefined && (linkedEventId === null || (linked.data === undefined && !linked.isPending));
  const { data: events = [] } = useCalendarEvents(window, { enabled: fallbackEnabled });

  if (!meeting) return undefined;
  if (linkedEventId !== null && linked.data !== undefined) return linked.data;
  return events.find((ev) => achillesConferenceOf(ev.conference)?.meetingId === meeting.id);
}

/** The agenda doc of the calendar event behind a meeting, by its visible event when there is one. */
export function useMeetingAgendaDocId(meeting: MeetingDetail | undefined): string | undefined {
  const visible = useVisibleMeetingEvent(meeting);
  return visible?.agendaDocId ?? undefined;
}
