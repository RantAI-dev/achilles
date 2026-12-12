import { useEffect, useState } from 'react';
import { ApiError } from '../../api/errors';
import { useCalendarEvent } from '../../api/queries/useCalendar';
import { useCalendarUiStore, type CalendarFocusEvent } from '../../store/calendarUiStore';
import type { CalendarViewMode } from '../../types/achilles';
import { eventOccursOnDate, mapEventResponseToView, type CalendarViewEvent } from './calendarMappers';
import { occurrenceKey } from './calendarOccurrence';

export interface CalendarFocusInput {
  effectiveViewMode: CalendarViewMode;
  todayIso: string;
  ianaTimeZone: string;
  /** Every loaded row, before the layer filter: a hidden layer is shown so the event can open. */
  events: readonly CalendarViewEvent[];
  /** True once the loaded window matches the selected date and has no fetch in flight. */
  eventsReady: boolean;
  setSelectedEventKey: (key: string | null) => void;
}

export interface CalendarFocus {
  /** Set when the focused event was deleted or is not visible to the caller. */
  unavailable: boolean;
  dismissUnavailable: () => void;
}

/** The popover trigger key the view renders for one row (see CalendarWeekView, CalendarDayView, CalendarMonthView). */
export function popoverKeyFor(view: CalendarViewMode, ev: CalendarViewEvent): string | null {
  const key = occurrenceKey(ev);
  if (view === 'month') return `month-${ev.date}-${key}`;
  if (view === 'week') return ev.isAllDay ? `week-allday-${ev.date}-${key}` : `week-${key}`;
  if (view === 'day') return ev.isAllDay ? `day-allday-${key}` : `day-${key}`;
  return null;
}

/**
 * Opens an event that a notification named. The Calendar moves to the event's date (a series
 * master goes to today, and opens its occurrence in the loaded window if there is one), then opens
 * the popover once that row is loaded, then clears the focus. A deleted or hidden event clears it
 * and reports `unavailable`.
 */
export function useCalendarFocus(input: CalendarFocusInput): CalendarFocus {
  const focus = useCalendarUiStore((s) => s.focusEvent);
  const clearFocusEvent = useCalendarUiStore((s) => s.clearFocusEvent);
  const eventQuery = useCalendarEvent(focus?.id ?? null);
  // The focus being resolved: its event's date is known and the view is moving to it.
  const [pending, setPending] = useState<{ focus: CalendarFocusEvent; date: string } | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  // A new focus clears the last notice.
  useEffect(() => {
    if (focus) setUnavailable(false);
  }, [focus]);

  // Once the focused event is known, move to its date. A rooms view has no event popover, so it
  // moves to the week view first.
  useEffect(() => {
    if (!focus || pending?.focus === focus) return;
    const event = eventQuery.data;
    if (!event || event.id !== focus.id) return;
    const ui = useCalendarUiStore.getState();
    const date =
      focus.parentId === null && event.rrule
        ? input.todayIso
        : mapEventResponseToView(event, input.ianaTimeZone).date;
    if (ui.viewMode === 'rooms') ui.setViewMode('week');
    ui.setSelectedDate(date);
    setPending({ focus, date });
  }, [focus, eventQuery.data, pending, input.todayIso, input.ianaTimeZone]);

  // Open the row once the view shows the target date and its rows are loaded.
  useEffect(() => {
    if (!pending || !input.eventsReady) return;
    const ui = useCalendarUiStore.getState();
    if (ui.selectedDate !== pending.date) return;
    const match = pickOccurrence(input.events, pending, ui.selectedDate, input.effectiveViewMode);
    if (match) {
      if (!ui.layers[match.layer]) ui.toggleLayer(match.layer);
      const key = popoverKeyFor(input.effectiveViewMode, match);
      if (key) input.setSelectedEventKey(key);
      // The week view hides other non-working days, so the next occurrence may have no column yet.
      if (input.effectiveViewMode === 'week') ui.setSelectedDate(match.date);
    }
    clearFocusEvent();
    setPending(null);
  }, [pending, input.eventsReady, input.events, input.effectiveViewMode, input.setSelectedEventKey, clearFocusEvent]);

  // A deleted or hidden event: the server answers 404 or 403.
  useEffect(() => {
    if (!focus || !eventQuery.isError) return;
    const error = eventQuery.error;
    if (error instanceof ApiError && (error.status === 404 || error.status === 403)) {
      setUnavailable(true);
    }
    clearFocusEvent();
    setPending(null);
  }, [focus, eventQuery.isError, eventQuery.error, clearFocusEvent]);

  return { unavailable, dismissUnavailable: () => setUnavailable(false) };
}

/**
 * The row to open: the focused event's own row, or for a series master the occurrence on the
 * selected date or else the next one in the loaded window.
 */
function pickOccurrence(
  events: readonly CalendarViewEvent[],
  pending: { focus: CalendarFocusEvent; date: string },
  selectedDate: string,
  view: CalendarViewMode
): CalendarViewEvent | null {
  const rows = events.filter((ev) => ev.id === pending.focus.id);
  const onOrAfter = rows
    .filter((ev) => ev.date >= selectedDate)
    .sort((a, b) => (a.date === b.date ? a.startAt.localeCompare(b.startAt) : a.date.localeCompare(b.date)));
  const pick = onOrAfter[0] ?? null;
  if (!pick) return null;
  // The day view shows only its own date, so an occurrence elsewhere in the window has no popover there.
  if (view === 'day' && !eventOccursOnDate(pick, selectedDate)) return null;
  return pick;
}
