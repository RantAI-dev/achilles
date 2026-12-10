// Turns the stored calendar records into the rows a read shows: one row per visible occurrence of a
// series, one per single event, and one per exception. Nothing is stored per occurrence; the rule
// expands at read time, minus the occurrences an exception replaces or cancels (docs/calendar-meetings.md).
import { expandRule, parseRule, type Occurrence, type SeriesStart } from '../lib/rrule';
import type { CalendarEventRecord } from './calendarStore';
import { intervalsOverlap, projectAllDayRange } from './calendarTime';
import { addDays, formatIsoDate, formatIsoInstant, parseIsoDate } from '../lib/rrule/date';

export interface SeriesRow {
  /** The record the row reads from: the series master, an exception, or a single event. */
  event: CalendarEventRecord;
  /** True for an occurrence the master's rule generates (its id is the master's id). */
  occurrence: boolean;
  /** The occurrence key: its start instant, or midnight UTC of its start date when all-day. Null for a record row. */
  key: string | null;
  startAt: string;
  endAt: string;
  startAtMs: number;
  endAtMs: number;
  /** The wall clock of this occurrence in the event's zone; null for all-day. */
  startLocal: string | null;
  startOn: string | null;
  endOn: string | null;
}

export interface TimeWindow {
  fromMs: number;
  toMs: number;
}

/**
 * The stored record of an exception: a copy of its master with the series fields cleared, naming the
 * occurrence it replaces. Both the `this` edit and the seeded fixture exceptions build records this way.
 */
export function exceptionRecordOf(
  master: CalendarEventRecord,
  instantKey: string | null,
  id: string,
  slotSeq: string,
  now: string,
): CalendarEventRecord {
  return {
    ...master,
    id,
    slotSeq,
    attendees: master.attendees.map((a) => ({ ...a })),
    conference: master.conference ? { ...master.conference } : null,
    createdAt: now,
    updatedAt: now,
    rrule: null,
    seriesId: master.id,
    recurrenceInstanceStart: instantKey,
  };
}

/** A record without the series fields reads as a single event. */
export function hasRule<T extends { rrule?: string | null }>(ev: T): ev is T & { rrule: string } {
  return typeof ev.rrule === 'string';
}

/** An exception of a series: a record that names its master. */
export function isExceptionRecord<T extends { seriesId?: string | null }>(ev: T): ev is T & { seriesId: string } {
  return typeof ev.seriesId === 'string';
}

export function seriesStartOf(ev: CalendarEventRecord): SeriesStart | null {
  if (ev.isAllDay) {
    return ev.startOn && ev.endOn ? { kind: 'allDay', startOn: ev.startOn, endOn: ev.endOn } : null;
  }
  if (!ev.startLocal || !ev.timeZone || ev.durationMinutes === null) return null;
  return { kind: 'timed', startLocal: ev.startLocal, timeZone: ev.timeZone, durationMinutes: ev.durationMinutes };
}

export function occurrenceKey(o: Occurrence): string {
  return 'startAt' in o ? o.startAt : `${o.startOn}T00:00:00.000Z`;
}

/** The keys an exception of `masterId` replaces, whether it moved or cancelled them. */
export function replacedKeys(events: Iterable<CalendarEventRecord>, masterId: string): Set<string> {
  const keys = new Set<string>();
  for (const ev of events) {
    if (ev.seriesId === masterId && typeof ev.recurrenceInstanceStart === 'string') keys.add(ev.recurrenceInstanceStart);
  }
  return keys;
}

type Interval = Omit<SeriesRow, 'event' | 'occurrence' | 'key'>;

/** The wall clock `ms` shows in `timeZone`, as `YYYY-MM-DDTHH:MM:SS`. */
export function wallClockIn(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}`;
}

/** The interval a single record or an exception occupies, in the given zone for all-day events. */
function recordInterval(ev: CalendarEventRecord, tz: string): Interval | null {
  if (!ev.isAllDay && ev.startAt && ev.endAt && ev.startAtMs !== null && ev.endAtMs !== null) {
    return { startAt: ev.startAt, endAt: ev.endAt, startAtMs: ev.startAtMs, endAtMs: ev.endAtMs, startLocal: ev.startLocal, startOn: null, endOn: null };
  }
  if (!ev.startOn || !ev.endOn) return null;
  return projectedOrNull(ev.startOn, ev.endOn, tz);
}

function projectedOrNull(startOn: string, endOn: string, tz: string): Interval | null {
  const projected = projectAllDayRange(startOn, endOn, tz);
  return projected ? { ...projected, startLocal: null, startOn, endOn } : null;
}

function inWindow(interval: { startAtMs: number; endAtMs: number }, window: TimeWindow | null): boolean {
  return !window || intervalsOverlap(interval.startAtMs, interval.endAtMs, window.fromMs, window.toMs);
}

/** The rows of one master: its generated occurrences, without the ones an exception replaces. */
export function occurrenceRows(
  master: CalendarEventRecord,
  replaced: Set<string>,
  tz: string,
  window: TimeWindow | null,
): SeriesRow[] {
  if (!hasRule(master) || master.cancelledAt !== null) return [];
  const start = seriesStartOf(master);
  if (!start) return [];
  const parsed = parseRule(master.rrule, start, false, 'stored');
  if (!parsed.ok) return [];

  let expandWindow: Parameters<typeof expandRule>[2];
  if (window) {
    expandWindow =
      start.kind === 'timed'
        ? { fromAt: formatIsoInstant(window.fromMs), toAt: formatIsoInstant(window.toMs) }
        : {
            fromOn: formatIsoDate(addDays(parseIsoDate(new Date(window.fromMs).toISOString().slice(0, 10))!, -1)),
            toOn: formatIsoDate(addDays(parseIsoDate(new Date(window.toMs).toISOString().slice(0, 10))!, 1)),
          };
  }

  const rows: SeriesRow[] = [];
  for (const o of expandRule(parsed.rule, start, expandWindow)) {
    const key = occurrenceKey(o);
    if (replaced.has(key)) continue;
    const interval =
      'startAt' in o
        ? {
            startAt: o.startAt,
            endAt: o.endAt,
            startAtMs: Date.parse(o.startAt),
            endAtMs: Date.parse(o.endAt),
            startLocal: wallClockIn(Date.parse(o.startAt), master.timeZone ?? tz),
            startOn: null,
            endOn: null,
          }
        : projectedOrNull(o.startOn, o.endOn, tz);
    if (!interval || !inWindow(interval, window)) continue;
    rows.push({ event: master, occurrence: true, key, ...interval });
  }
  return rows;
}

/** The row of a single event or an exception, or none when it is cancelled or outside the window. */
export function recordRow(ev: CalendarEventRecord, tz: string, window: TimeWindow | null): SeriesRow[] {
  if (ev.cancelledAt !== null) return [];
  const interval = recordInterval(ev, tz);
  if (!interval || !inWindow(interval, window)) return [];
  return [{ event: ev, occurrence: false, key: ev.recurrenceInstanceStart, ...interval }];
}

/** Every visible row of one record: a master's occurrences, or a single event or exception. */
export function rowsOf(
  ev: CalendarEventRecord,
  events: readonly CalendarEventRecord[],
  tz: string,
  window: TimeWindow | null,
): SeriesRow[] {
  if (hasRule(ev)) return occurrenceRows(ev, replacedKeys(events, ev.id), tz, window);
  // Cancelling a series cancels its exceptions with it; they stay on record but show nowhere.
  if (isExceptionRecord(ev) && events.some((m) => m.id === ev.seriesId && m.cancelledAt !== null)) return [];
  return recordRow(ev, tz, window);
}
