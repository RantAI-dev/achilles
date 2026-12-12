import { useMemo } from 'react';
import { MAX_WINDOW_DAYS } from '../../../api/clients/calendar';
import type { EventResponse } from '../../../api/clients/calendar';
import type { MeetingDetail } from '../../../api/clients/meetings';
import { achillesConferenceOf, useCalendarEvent, useCalendarEvents } from '../../../api/queries/useCalendar';
import { addDays, getTimezoneIana } from '../../../lib/schedule';
import { calendarNowInZone } from '../../calendar/calendarNow';
import { startOfDayInstant, toWireInstant } from '../../../lib/zonedTime';
import { useCalendarUiStore } from '../../../store/calendarUiStore';

/**
 * The events window that can hold a meeting's calendar event, at most `MAX_WINDOW_DAYS` long (the
 * server's limit). A linked event the caller cannot read is a series whose occurrence near today invited
 * them, so that search is centred on today. A meeting with no linked event books its event on or after the
 * day it was created, so that search starts a week before `createdAt`.
 */
export function agendaWindowFor(
  unlinkedCreatedAt: string | undefined,
  todayIso: string,
  timeZone: string
): { fromAt: string; toAt: string } {
  const createdDay = unlinkedCreatedAt?.slice(0, 10);
  const fromDay = createdDay
    ? addDays(createdDay < todayIso ? createdDay : todayIso, -7)
    : addDays(todayIso, -Math.floor(MAX_WINDOW_DAYS / 2));
  const toDay = addDays(fromDay, MAX_WINDOW_DAYS - 1);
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
  const unlinkedCreatedAt = linkedEventId === null ? meeting?.createdAt : undefined;
  const todayIso = calendarNowInZone(Date.now(), timeZone).dateIso;
  const window = useMemo(() => agendaWindowFor(unlinkedCreatedAt, todayIso, timeZone), [unlinkedCreatedAt, todayIso, timeZone]);

  const linked = useCalendarEvent(linkedEventId, { enabled: meeting !== undefined });
  const fallbackEnabled =
    meeting !== undefined && (linkedEventId === null || (linked.data === undefined && !linked.isPending));
  const { data: events = [] } = useCalendarEvents(window, { enabled: fallbackEnabled });

  if (!meeting) return undefined;
  if (linkedEventId !== null && linked.data !== undefined) return linked.data;
  const matches = events.filter((ev) => achillesConferenceOf(ev.conference)?.meetingId === meeting.id);
  return matches.find((ev) => ev.agendaDocId) ?? matches[0];
}

/** The agenda doc of the calendar event behind a meeting, by its visible event when there is one. */
export function useMeetingAgendaDocId(meeting: MeetingDetail | undefined): string | undefined {
  const visible = useVisibleMeetingEvent(meeting);
  return visible?.agendaDocId ?? undefined;
}
