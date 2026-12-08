import { useMemo } from 'react';
import type { MeetingDetail } from '../../../api/clients/meetings';
import { achillesConferenceOf, useCalendarEvent, useCalendarEvents } from '../../../api/queries/useCalendar';
import { addDays, getTimezoneIana, getTodayIso } from '../../../lib/schedule';
import { startOfDayInstant, toWireInstant } from '../../../lib/zonedTime';
import { useCalendarUiStore } from '../../../store/calendarUiStore';

/**
 * The events window that can hold a meeting's calendar event. A meeting created from Meetings books
 * its event on or after the day it was created, so the window starts a week before `createdAt`,
 * not a week before today: an older meeting would otherwise lose its agenda link.
 */
export function agendaWindowFor(
  createdAt: string | undefined,
  todayIso: string,
  timeZone: string
): { fromAt: string; toAt: string } {
  const createdDay = createdAt ? createdAt.slice(0, 10) : todayIso;
  const fromDay = addDays(createdDay < todayIso ? createdDay : todayIso, -7);
  const toDay = addDays(todayIso, 30);
  return {
    fromAt: toWireInstant(startOfDayInstant(fromDay, timeZone) ?? new Date()),
    toAt: toWireInstant(startOfDayInstant(toDay, timeZone) ?? new Date()),
  };
}

/** The agenda doc of the calendar event behind a meeting, by `calendarEventId` when the server set one. */
export function useMeetingAgendaDocId(meeting: MeetingDetail | undefined): string | undefined {
  const timeZone = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const linkedEventId = meeting?.calendarEventId ?? null;
  const createdAt = meeting?.createdAt;
  const window = useMemo(() => agendaWindowFor(createdAt, getTodayIso(), timeZone), [createdAt, timeZone]);

  const { data: linkedEvent } = useCalendarEvent(linkedEventId, { enabled: meeting !== undefined });
  const { data: events = [] } = useCalendarEvents(window, {
    enabled: meeting !== undefined && linkedEventId === null,
  });

  if (!meeting) return undefined;
  if (linkedEventId !== null) return linkedEvent?.agendaDocId ?? undefined;
  return (
    events.find((ev) => achillesConferenceOf(ev.conference)?.meetingId === meeting.id && ev.agendaDocId)
      ?.agendaDocId ?? undefined
  );
}
