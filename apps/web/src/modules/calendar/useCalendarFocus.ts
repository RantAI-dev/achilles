import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../../api/errors';
import { useCalendarEvent, useCalendarEvents } from '../../api/queries/useCalendar';
import { useCalendarUiStore, type CalendarFocusEvent } from '../../store/calendarUiStore';
import type { CalendarViewMode } from '../../types/achilles';
import {
  eventOccursOnDate,
  mapEventResponseToView,
  type CalendarViewEvent,
} from './calendarMappers';
import { occurrenceKey } from './calendarOccurrence';
import {
  earliestLiveRow,
  fallbackWindowOf,
  findTargetRow,
  planSeriesSearch,
  searchWindowOf,
  seriesRowsOf,
  targetOf,
  type SeriesPlan,
  type SeriesTarget,
} from './calendarFocusSeries';

export interface CalendarFocusInput {
  effectiveViewMode: CalendarViewMode;
  todayIso: string;
  ianaTimeZone: string;
  /** Every loaded row, before the layer filter: a hidden layer is shown so the event can open. */
  events: readonly CalendarViewEvent[];
  /** True once the loaded window matches the selected date and has no fetch in flight. */
  eventsReady: boolean;
  /** Selects the opened row's popover and asks the view to scroll it into view. Only a focus calls this, never a click. */
  /** Opens the popover of `key`; `match` is the row it belongs to. */
  openFocusedEventKey: (key: string, match: CalendarViewEvent) => void;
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

type Resolution =
  /** A focused series is searched one list window at a time. The view does not move during the search. */
  | { kind: 'search'; focus: CalendarFocusEvent; plan: SeriesPlan; step: number; fallbackDate: string }
  /** The view moves to the target's day; the row opens once that day's rows are loaded. */
  | { kind: 'open'; focus: CalendarFocusEvent; date: string; target: SeriesTarget | null };

/**
 * Opens an event that a notification named. A series master opens its next live occurrence, the
 * one after a cancelled one, or else the fallback of calendarFocusSeries.ts. The Calendar
 * moves to that day, opens the popover once the row is loaded, then clears the focus. A deleted or
 * hidden event clears it and reports `unavailable`. A date or view change the user makes while the
 * focus resolves drops the focus.
 */
export function useCalendarFocus(input: CalendarFocusInput): CalendarFocus {
  const { effectiveViewMode, todayIso, ianaTimeZone, events, eventsReady, openFocusedEventKey } = input;
  const focus = useCalendarUiStore((s) => s.focusEvent);
  const clearFocusEvent = useCalendarUiStore((s) => s.clearFocusEvent);
  const selectedDate = useCalendarUiStore((s) => s.selectedDate);
  const viewMode = useCalendarUiStore((s) => s.viewMode);
  const eventQuery = useCalendarEvent(focus?.id ?? null);
  const [resolution, setResolution] = useState<Resolution | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  // The date and view the hook wrote last. A store change to anything else came from the user.
  const ownWrite = useRef({ selectedDate, viewMode });
  const resolvedFocus = resolution?.focus ?? null;

  const searchStep = resolution?.kind === 'search' ? resolution.step : 0;
  // After the last window, one more request finds the fallback's row, which may have been moved.
  const fallbackDay =
    resolution?.kind === 'search' && searchStep >= resolution.plan.windows ? (resolution.plan.fallback?.date ?? null) : null;
  const searchWindow = useMemo(
    () => (fallbackDay ? fallbackWindowOf(fallbackDay, ianaTimeZone) : searchWindowOf(todayIso, searchStep, ianaTimeZone)),
    [todayIso, searchStep, fallbackDay, ianaTimeZone]
  );
  const searchQuery = useCalendarEvents(searchWindow, {
    includeCancelled: true,
    enabled: resolution?.kind === 'search',
  });
  const searchReady = searchQuery.isSuccess && !searchQuery.isFetching;
  const searchData = searchQuery.data;

  // The hook's own move: a rooms view has no event popover, so it moves to the week view first.
  const openAt = useCallback((next: CalendarFocusEvent, date: string, target: SeriesTarget | null) => {
    const ui = useCalendarUiStore.getState();
    const nextView = ui.viewMode === 'rooms' ? 'week' : ui.viewMode;
    ownWrite.current = { selectedDate: date, viewMode: nextView };
    if (nextView !== ui.viewMode) ui.setViewMode(nextView);
    ui.setSelectedDate(date);
    setResolution({ kind: 'open', focus: next, date, target });
  }, []);

  // A new focus clears the last notice. From here on, any other date or view is the user's choice,
  // also before the event has loaded or while the Calendar was closed.
  useEffect(() => {
    if (!focus) return;
    setUnavailable(false);
    const { focusFrom } = useCalendarUiStore.getState();
    if (focusFrom) ownWrite.current = focusFrom;
  }, [focus]);

  // A resolution belongs to the focus that started it. Another focus, or none, drops it.
  useEffect(() => {
    setResolution((current) => (current?.focus === focus ? current : null));
  }, [focus]);

  // Once the focused event is known: a series master searches for its next live occurrence; any
  // other event opens on its own day, or on today for a master the search cannot expand.
  useEffect(() => {
    if (!focus || resolvedFocus === focus) return;
    const event = eventQuery.data;
    if (!event || event.id !== focus.id) return;
    const isMaster = focus.parentId === null && Boolean(event.rrule);
    const plan = isMaster ? planSeriesSearch(event, ianaTimeZone, todayIso) : null;
    if (plan) {
      setResolution({
        kind: 'search',
        focus,
        plan,
        step: 0,
        fallbackDate: mapEventResponseToView(event, ianaTimeZone).date,
      });
      return;
    }
    const date = isMaster ? todayIso : mapEventResponseToView(event, ianaTimeZone).date;
    openAt(focus, date, null);
  }, [focus, resolvedFocus, eventQuery.data, todayIso, ianaTimeZone, openAt]);

  // One search window is loaded: the earliest live occurrence in it wins. Otherwise the next window
  // is requested, and after the last window the plan's fallback occurrence opens.
  useEffect(() => {
    if (resolution?.kind !== 'search' || !searchReady || !searchData) return;
    const rows = seriesRowsOf(
      searchData.map((ev) => mapEventResponseToView(ev, ianaTimeZone)),
      resolution.focus.id
    );
    const { plan, step } = resolution;
    if (plan.fallback && step >= plan.windows) {
      const row = findTargetRow(rows, { id: resolution.focus.id, slotKey: plan.fallback.key });
      openAt(resolution.focus, row?.date ?? plan.fallback.date, row && targetOf(row));
      return;
    }
    const answer = earliestLiveRow(rows, todayIso);
    if (answer) {
      openAt(resolution.focus, answer.date, targetOf(answer));
      return;
    }
    if (step + 1 < plan.windows || plan.fallback) setResolution({ ...resolution, step: step + 1 });
    else openAt(resolution.focus, resolution.fallbackDate, null);
  }, [resolution, searchReady, searchData, todayIso, ianaTimeZone, openAt]);

  // A search request failed: go to today and open what the view has loaded there.
  useEffect(() => {
    if (resolution?.kind === 'search' && searchQuery.isError) openAt(resolution.focus, todayIso, null);
  }, [resolution, searchQuery.isError, todayIso, openAt]);

  // Open the row once the view shows the target day and its rows are loaded.
  useEffect(() => {
    if (resolution?.kind !== 'open' || !eventsReady) return;
    const ui = useCalendarUiStore.getState();
    if (ui.selectedDate !== resolution.date || ui.viewMode !== ownWrite.current.viewMode) return;
    const match = resolution.target
      ? findTargetRow(seriesRowsOf(events, resolution.focus.id), resolution.target)
      : pickOccurrence(events, resolution.focus, ui.selectedDate, effectiveViewMode);
    if (match) {
      if (!ui.layers[match.layer]) ui.toggleLayer(match.layer);
      const key = popoverKeyFor(effectiveViewMode, match);
      if (key) openFocusedEventKey(key, match);
      // The week view hides other non-working days, so the next occurrence may have no column yet.
      if (effectiveViewMode === 'week') {
        ownWrite.current = { ...ownWrite.current, selectedDate: match.date };
        ui.setSelectedDate(match.date);
      }
    }
    clearFocusEvent();
    setResolution(null);
  }, [resolution, eventsReady, events, effectiveViewMode, openFocusedEventKey, clearFocusEvent]);

  // The user moved the date or the view while the focus resolved: drop it, so nothing opens later.
  useEffect(() => {
    if (!focus) return;
    if (selectedDate === ownWrite.current.selectedDate && viewMode === ownWrite.current.viewMode) return;
    setResolution(null);
    clearFocusEvent();
  }, [focus, resolution, selectedDate, viewMode, clearFocusEvent]);

  // A deleted or hidden event: the server answers 404 or 403.
  useEffect(() => {
    if (!focus || !eventQuery.isError) return;
    const error = eventQuery.error;
    if (error instanceof ApiError && (error.status === 404 || error.status === 403)) {
      setUnavailable(true);
    }
    clearFocusEvent();
    setResolution(null);
  }, [focus, eventQuery.isError, eventQuery.error, clearFocusEvent]);

  return { unavailable, dismissUnavailable: () => setUnavailable(false) };
}

/**
 * The row of one event by id on or after the selected day, earliest first. Used when the focus names
 * an exact occurrence (its own id, cancelled or not) or a single event.
 */
function pickOccurrence(
  events: readonly CalendarViewEvent[],
  focus: CalendarFocusEvent,
  selectedDate: string,
  view: CalendarViewMode
): CalendarViewEvent | null {
  const rows = events.filter((ev) => ev.id === focus.id);
  const onOrAfter = rows
    .filter((ev) => ev.date >= selectedDate)
    .sort((a, b) => (a.date === b.date ? a.startAt.localeCompare(b.startAt) : a.date.localeCompare(b.date)));
  const pick = onOrAfter[0] ?? null;
  if (!pick) return null;
  // The day view shows only its own date, so an occurrence elsewhere in the window has no popover there.
  if (view === 'day' && !eventOccursOnDate(pick, selectedDate)) return null;
  return pick;
}
