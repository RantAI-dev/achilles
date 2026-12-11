// The cancelled-inclusive rows of `GET /v1/calendar/events?includeCancelled=true`, mirroring the
// server's list predicate (crates/achilles-calendar/src/events/recurrence/window.rs). Live reads
// keep using `rowsOf` in calendarSeriesRows.ts, so holds, free/busy and availability never see a
// cancelled row; this expansion is only for the list handler's inclusive branch. A cancelled
// master expands minus the occurrences an exception replaces; a cancelled exception or single
// shows at its own time, unless it is a tombstone whose slot its master no longer has.
import { expandRule, parseRule } from '../lib/rrule';
import { addDays, formatIsoDate, formatIsoInstant, parseIsoDate } from '../lib/rrule/date';
import type { CalendarEventRecord } from './calendarStore';
import {
  hasRule,
  isExceptionRecord,
  occurrenceKey,
  occurrenceRows,
  recordRow,
  replacedKeys,
  seriesStartOf,
  wallClockIn,
  type SeriesRow,
  type TimeWindow,
} from './calendarSeriesRows';
import { intervalsOverlap, projectAllDayRange } from './calendarTime';

const DAY_MS = 86_400_000;

/** Whether `userId` already removed the event (or its series master) from their own calendar. */
export function hasCalendarRemoval(
  removals: ReadonlySet<string>,
  orgId: string,
  userId: string,
  eventId: string,
  seriesId: string | null,
): boolean {
  return removals.has(`${orgId}|${eventId}|${userId}`) || (seriesId !== null && removals.has(`${orgId}|${seriesId}|${userId}`));
}

/** Records a per-person removal of a cancelled event; storing it twice changes nothing. */
export function addCalendarRemoval(removals: Set<string>, orgId: string, userId: string, eventId: string): void {
  removals.add(`${orgId}|${eventId}|${userId}`);
}

function inWindow(row: { startAtMs: number; endAtMs: number }, window: TimeWindow | null): boolean {
  return !window || intervalsOverlap(row.startAtMs, row.endAtMs, window.fromMs, window.toMs);
}

/** The row of one cancelled single event or exception at its own time, or none outside the window. */
function cancelledRecordRow(ev: CalendarEventRecord, tz: string, window: TimeWindow | null): SeriesRow[] {
  if (!ev.isAllDay && ev.startAt && ev.endAt && ev.startAtMs !== null && ev.endAtMs !== null) {
    const row: SeriesRow = {
      event: ev,
      occurrence: false,
      key: ev.recurrenceInstanceStart,
      startAt: ev.startAt,
      endAt: ev.endAt,
      startAtMs: ev.startAtMs,
      endAtMs: ev.endAtMs,
      startLocal: ev.startLocal,
      startOn: null,
      endOn: null,
    };
    return inWindow(row, window) ? [row] : [];
  }
  if (!ev.startOn || !ev.endOn) return [];
  const projected = projectAllDayRange(ev.startOn, ev.endOn, tz);
  if (!projected) return [];
  const row: SeriesRow = {
    event: ev,
    occurrence: false,
    key: ev.recurrenceInstanceStart,
    ...projected,
    startLocal: null,
    startOn: ev.startOn,
    endOn: ev.endOn,
  };
  return inWindow(row, window) ? [row] : [];
}

/** Whether the master's rule still generates an occurrence at `keyMs` (the server's stale-tombstone check). */
function keyOccurs(master: CalendarEventRecord, keyMs: number): boolean {
  if (!hasRule(master)) return false;
  const start = seriesStartOf(master);
  if (!start) return false;
  const parsed = parseRule(master.rrule, start, false, 'stored');
  if (!parsed.ok) return false;
  const window =
    start.kind === 'timed'
      ? { fromAt: formatIsoInstant(keyMs - 1), toAt: formatIsoInstant(keyMs + 1) }
      : {
          fromOn: formatIsoDate(addDays(parseIsoDate(new Date(keyMs).toISOString().slice(0, 10))!, -1)),
          toOn: formatIsoDate(addDays(parseIsoDate(new Date(keyMs + DAY_MS).toISOString().slice(0, 10))!, 1)),
        };
  return expandRule(parsed.rule, start, window).some((o) => occurrenceKey(o) === formatIsoInstant(keyMs));
}

/** The occurrences of a cancelled master, without the ones an exception replaces. */
function cancelledOccurrenceRows(
  master: CalendarEventRecord,
  replaced: Set<string>,
  tz: string,
  window: TimeWindow | null,
): SeriesRow[] {
  const start = seriesStartOf(master);
  if (!start || !hasRule(master)) return [];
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
    let projected: Omit<SeriesRow, 'event' | 'occurrence' | 'key'> | null;
    if ('startAt' in o) {
      projected = {
        startAt: o.startAt,
        endAt: o.endAt,
        startAtMs: Date.parse(o.startAt),
        endAtMs: Date.parse(o.endAt),
        startLocal: wallClockIn(Date.parse(o.startAt), master.timeZone ?? tz),
        startOn: null,
        endOn: null,
      };
    } else if (o.startOn && o.endOn) {
      const p = projectAllDayRange(o.startOn, o.endOn, tz);
      projected = p ? { ...p, startLocal: null, startOn: o.startOn, endOn: o.endOn } : null;
    } else {
      projected = null;
    }
    if (!projected || !inWindow(projected, window)) continue;
    rows.push({ event: master, occurrence: true, key, ...projected });
  }
  return rows;
}

/**
 * Every row the inclusive list shows for one record: live rows exactly as `rowsOf` gives them
 * (a live exception of a cancelled master shows nowhere, as on the server), plus the cancelled
 * rows. The caller applies the visibility and removal predicates per record.
 */
export function rowsIncludingCancelled(
  ev: CalendarEventRecord,
  events: readonly CalendarEventRecord[],
  tz: string,
  window: TimeWindow | null,
): SeriesRow[] {
  if (hasRule(ev)) {
    if (ev.cancelledAt === null) return occurrenceRows(ev, replacedKeys(events, ev.id), tz, window);
    return cancelledOccurrenceRows(ev, replacedKeys(events, ev.id), tz, window);
  }
  if (isExceptionRecord(ev)) {
    const master = events.find((m) => m.id === ev.seriesId);
    if (ev.cancelledAt === null) {
      if (master && master.cancelledAt !== null) return [];
      return recordRow(ev, tz, window);
    }
    if (master && ev.recurrenceInstanceStart !== null && !keyOccurs(master, Date.parse(ev.recurrenceInstanceStart))) return [];
    return cancelledRecordRow(ev, tz, window);
  }
  if (ev.cancelledAt === null) return recordRow(ev, tz, window);
  return cancelledRecordRow(ev, tz, window);
}
