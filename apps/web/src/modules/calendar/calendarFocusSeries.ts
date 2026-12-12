import { MAX_WINDOW_DAYS, type EventResponse } from '../../api/clients/calendar';
import type { CalendarWindow } from '../../api/queries/useCalendar';
import { expandRule, parseRule, type Occurrence, type SeriesStart, type Window } from '../../lib/rrule';
import { occurrenceKeyMs } from '../../lib/rrule/split';
import { addDays } from '../../lib/schedule';
import { instantToWallClock, startOfDayInstant, toWireInstant } from '../../lib/zonedTime';
import { isCancelledEvent } from './cancelledEvent';
import type { CalendarViewEvent } from './calendarMappers';
import { masterSeriesStart } from './scopedPatch';

/**
 * The days one search request covers. The API caps a list window at MAX_WINDOW_DAYS; one day less
 * keeps a window inside that cap when a daylight-saving change makes a day 23 or 25 hours long.
 */
export const SEARCH_WINDOW_DAYS = MAX_WINDOW_DAYS - 1;

/**
 * The search makes at most this many list requests, one per window from today: about 1.5 years.
 * A series with nothing live for longer opens its first occurrence past them without looking further.
 * Each window is a fetch, so the cap stays small.
 */
export const MAX_SEARCH_WINDOWS = 6;

/** One occurrence the rule generates: its instance key (the rule's start instant) and its day in the viewer's zone. */
export interface SeriesCandidate {
  key: string;
  date: string;
}

/** The row a focus opens: its id, and the instance key of the slot the row takes (null when it has none). */
export interface SeriesTarget {
  id: string;
  slotKey: string | null;
}

export interface SeriesPlan {
  /** List requests to make, one per window from today, in order. */
  windows: number;
  /**
   * Opened when no window holds a live occurrence, cancelled or not: the rule's first occurrence
   * past the windows, or else its last one.
   */
  fallback: SeriesCandidate | null;
}

function candidateOf(occurrence: Occurrence, viewerTimeZone: string): SeriesCandidate {
  return {
    key: new Date(occurrenceKeyMs(occurrence)).toISOString(),
    date: 'startOn' in occurrence ? occurrence.startOn : instantToWallClock(occurrence.startAt, viewerTimeZone).slice(0, 10),
  };
}

function intervalDays(freq: string, interval: number): number {
  if (freq === 'DAILY') return interval;
  if (freq === 'WEEKLY') return interval * 7;
  if (freq === 'MONTHLY') return interval * 32;
  return interval * 367;
}

function dedupeSorted(candidates: SeriesCandidate[]): SeriesCandidate[] {
  const seen = new Set<string>();
  const out: SeriesCandidate[] = [];
  for (const candidate of [...candidates].sort((a, b) => a.key.localeCompare(b.key))) {
    if (seen.has(candidate.key)) continue;
    seen.add(candidate.key);
    out.push(candidate);
  }
  return out;
}

/** The span from two days before today over `days` days, in the series' own zone. */
function spanWindow(start: SeriesStart, todayIso: string, days: number): Window | null {
  const fromDate = addDays(todayIso, -2);
  const toDate = addDays(todayIso, days + 2);
  if (start.kind === 'allDay') return { fromOn: fromDate, toOn: toDate };
  const from = startOfDayInstant(fromDate, start.timeZone);
  const to = startOfDayInstant(toDate, start.timeZone);
  return from && to ? { fromAt: toWireInstant(from), toAt: toWireInstant(to) } : null;
}

/**
 * How the search for a focused series runs. The span is at least a year and at least two rule
 * intervals, and never more than MAX_SEARCH_WINDOWS windows. Null when the rule cannot be expanded.
 * The caller then opens the master's own day, as before.
 */
export function planSeriesSearch(master: EventResponse, viewerTimeZone: string, todayIso: string): SeriesPlan | null {
  if (!master.rrule) return null;
  const start = masterSeriesStart(master);
  if (!start) return null;
  const parsed = parseRule(master.rrule, start, false, 'stored');
  if (!parsed.ok) return null;
  const rule = parsed.rule;

  const spanDays = Math.min(
    Math.max(366, 2 * intervalDays(rule.freq, rule.interval) + 62),
    MAX_SEARCH_WINDOWS * SEARCH_WINDOW_DAYS
  );
  const windows = Math.ceil(spanDays / SEARCH_WINDOW_DAYS);
  const searchEnd = addDays(todayIso, windows * SEARCH_WINDOW_DAYS);
  // A bounded rule expands in full; an open one far enough to hold an occurrence past the windows.
  // Four intervals: a yearly 29 February skips three of them.
  const bounded = rule.count !== null || rule.until !== null;
  let span: Window | undefined;
  if (!bounded) {
    const window = spanWindow(
      start,
      todayIso,
      windows * SEARCH_WINDOW_DAYS + 4 * intervalDays(rule.freq, rule.interval) + 62
    );
    if (!window) return null;
    span = window;
  }
  const all = dedupeSorted(expandRule(rule, start, span).map((o) => candidateOf(o, viewerTimeZone)));
  return {
    windows,
    fallback: all.find((c) => c.date >= searchEnd) ?? all[all.length - 1] ?? null,
  };
}

/**
 * The list window of search request `index`: SEARCH_WINDOW_DAYS days from today. Each window starts
 * where the one before it ends, so the windows leave no day out, and a moved occurrence on any
 * day is seen in the window that holds it.
 */
export function searchWindowOf(todayIso: string, index: number, viewerTimeZone: string): CalendarWindow {
  const fromDate = addDays(todayIso, index * SEARCH_WINDOW_DAYS);
  const toDate = addDays(fromDate, SEARCH_WINDOW_DAYS);
  const from = startOfDayInstant(fromDate, viewerTimeZone) ?? new Date(`${fromDate}T00:00:00.000Z`);
  const to = startOfDayInstant(toDate, viewerTimeZone) ?? new Date(`${toDate}T00:00:00.000Z`);
  return { fromAt: toWireInstant(from), toAt: toWireInstant(to) };
}

/** The window for the row of the fallback occurrence, wide enough to find it when it was moved by weeks. */
export function fallbackWindowOf(date: string, viewerTimeZone: string): CalendarWindow {
  return searchWindowOf(addDays(date, -SEARCH_WINDOW_DAYS / 2), 0, viewerTimeZone);
}

/** The rows of one series in a list: its occurrences (their id is the master's) and its exceptions (seriesId names it). */
export function seriesRowsOf(rows: readonly CalendarViewEvent[], masterId: string): CalendarViewEvent[] {
  return rows.filter((row) => row.id === masterId || row.seriesId === masterId);
}

/**
 * The live row on the earliest day from today on, then the earliest start. A moved occurrence
 * counts on its new day, whatever slot it came from. A cancelled row and a day before today do not
 * count. An occurrence earlier today that has already ended still counts.
 */
export function earliestLiveRow(rows: readonly CalendarViewEvent[], todayIso: string): CalendarViewEvent | null {
  let best: CalendarViewEvent | null = null;
  for (const row of rows) {
    if (isCancelledEvent(row) || row.date < todayIso) continue;
    if (best === null || row.date < best.date || (row.date === best.date && row.startAt < best.startAt)) {
      best = row;
    }
  }
  return best;
}

/** The row a target names: the row that takes its slot (a live occurrence, a moved one or a cancelled one). */
export function findTargetRow(rows: readonly CalendarViewEvent[], target: SeriesTarget): CalendarViewEvent | null {
  if (target.slotKey === null) return rows.find((row) => row.id === target.id) ?? null;
  return rows.find((row) => row.recurrenceInstanceStart === target.slotKey) ?? null;
}

/** The target of a row, so a later load finds the same slot again. */
export function targetOf(row: CalendarViewEvent): SeriesTarget {
  return { id: row.id, slotKey: row.recurrenceInstanceStart };
}
