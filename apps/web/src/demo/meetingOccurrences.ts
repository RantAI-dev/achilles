// Which occurrence of a series a meetings join targets, on the demo transport (door 1). This mirrors
// the server pair `crates/achilles-calendar/src/events/occurrences.rs` (the selection) and
// `crates/achilles-meetings/src/occurrence_gate.rs` (the join decision), so both doors refuse the
// same joins with the same codes. The clock is a parameter: the join handler passes
// `ctx.store.meetings.nowMs()`, and this file never reads `Date.now()` itself.
import { expandRule, parseRule, type Occurrence, type Rule, type SeriesStart, type Window } from '../lib/rrule';
import { addDays, formatIsoDate, formatIsoInstant, parseIsoDate } from '../lib/rrule/date';
import { seriesStartOf } from './calendarSeriesRows';
import { resolveTimedSlot } from './calendarTime';
import type { CalendarEventRecord } from './calendarStore';
import type { MeetingRecord } from './meetingsStore';

/** The early-join window before an occurrence's start, in milliseconds (achilles-core's EARLY_JOIN_MS). */
export const EARLY_JOIN_MS = 15 * 60 * 1000;

const DAY_MS = 86_400_000;
// The server expands the rule only near the asked instant, with two days of slack beyond the
// duration and the early window on either side (occurrences.rs).
const WINDOW_SLACK_MS = 48 * 60 * 60 * 1000;

export type OccurrenceState =
  | { kind: 'open'; startMs: number; endMs: number }
  | { kind: 'cancelled'; startMs: number; endMs: number }
  | { kind: 'seriesEnded' }
  | { kind: 'none' };

interface OccurrenceSpan {
  startMs: number;
  endMs: number;
  cancelled: boolean;
}

/**
 * Picks the occurrence a join at `atMs` targets from a prepared occurrence list. An occurrence's
 * join span is `[startMs - EARLY_JOIN_MS, endMs)`: an open occurrence whose span contains `atMs`
 * wins (the latest start when several do), then a cancelled one, then `SeriesEnded` when the
 * bounded series' last end is at or before `atMs`, else `None`.
 */
export function selectOccurrence(
  spans: readonly OccurrenceSpan[],
  seriesLastEndMs: number | null,
  atMs: number,
): OccurrenceState {
  const containing = (cancelled: boolean): OccurrenceSpan | null => {
    let best: OccurrenceSpan | null = null;
    for (const o of spans) {
      if (o.cancelled !== cancelled) continue;
      if (atMs < o.startMs - EARLY_JOIN_MS || atMs >= o.endMs) continue;
      if (best === null || o.startMs > best.startMs) best = o;
    }
    return best;
  };
  const open = containing(false);
  if (open) return { kind: 'open', startMs: open.startMs, endMs: open.endMs };
  const cancelledSpan = containing(true);
  if (cancelledSpan) return { kind: 'cancelled', startMs: cancelledSpan.startMs, endMs: cancelledSpan.endMs };
  if (seriesLastEndMs !== null && atMs >= seriesLastEndMs) return { kind: 'seriesEnded' };
  return { kind: 'none' };
}

// Mirrors the server's `achilles_meeting_id`: a conference names a meeting only as an Achilles
// link carrying a join URL, so an exception whose conference was cleared or replaced is skipped.
function achillesMeetingId(conf: Record<string, unknown> | null): string | null {
  if (!conf || conf.provider !== 'achilles' || typeof conf.joinUrl !== 'string') return null;
  return typeof conf.meetingId === 'string' ? conf.meetingId : null;
}

/** The `[startMs, endMs)` span of one stored exception record, by its own (possibly moved) times. */
function recordSpanMs(ev: CalendarEventRecord): { startMs: number; endMs: number } | null {
  if (ev.isAllDay) {
    if (!ev.startOn || !ev.endOn) return null;
    const startMs = Date.parse(`${ev.startOn}T00:00:00.000Z`);
    const endMs = Date.parse(`${ev.endOn}T00:00:00.000Z`) + DAY_MS;
    return Number.isNaN(startMs) || Number.isNaN(endMs) ? null : { startMs, endMs };
  }
  if (ev.startAtMs !== null && ev.endAtMs !== null) return { startMs: ev.startAtMs, endMs: ev.endAtMs };
  if (!ev.startLocal || !ev.timeZone || ev.durationMinutes === null) return null;
  const resolved = resolveTimedSlot(ev.startLocal, ev.timeZone, ev.durationMinutes);
  return resolved ? { startMs: resolved.startAtMs, endMs: resolved.endAtMs } : null;
}

function occurrenceSpanMs(occ: Occurrence): { startMs: number; endMs: number } {
  if ('startAt' in occ) return { startMs: Date.parse(occ.startAt), endMs: Date.parse(occ.endAt) };
  return {
    startMs: Date.parse(`${occ.startOn}T00:00:00.000Z`),
    endMs: Date.parse(`${occ.endOn}T00:00:00.000Z`) + DAY_MS,
  };
}

function occurrenceKeyMs(occ: Occurrence): number {
  return 'startAt' in occ ? Date.parse(occ.startAt) : Date.parse(`${occ.startOn}T00:00:00.000Z`);
}

/**
 * The bound a bounded series ends at: the last generated occurrence's end, or for all-day series
 * one day past its span end — the server's `recurrence_end_at` column (compute_recurrence_end_at).
 */
function boundedLastEndMs(rule: Rule, start: SeriesStart): number | null {
  if (rule.count === null && rule.until === null) return null;
  const occs = expandRule(rule, start);
  const last = occs[occs.length - 1];
  if (!last) return null;
  if ('endAt' in last) return Date.parse(last.endAt);
  return Date.parse(`${last.endOn}T00:00:00.000Z`) + 2 * DAY_MS;
}

/** The expansion window around `atMs`, shaped as the server builds it for the same instant. */
function expandWindow(start: SeriesStart, atMs: number): Window {
  if (start.kind === 'timed') {
    const backMs = start.durationMinutes * 60_000 + EARLY_JOIN_MS + WINDOW_SLACK_MS;
    return {
      fromAt: formatIsoInstant(atMs - backMs),
      toAt: formatIsoInstant(atMs + EARLY_JOIN_MS + WINDOW_SLACK_MS),
    };
  }
  const spanDays = Math.max(
    0,
    Math.round((Date.parse(`${start.endOn}T00:00:00.000Z`) - Date.parse(`${start.startOn}T00:00:00.000Z`)) / DAY_MS),
  );
  const atDate = parseIsoDate(new Date(atMs).toISOString().slice(0, 10))!;
  return {
    fromOn: formatIsoDate(addDays(atDate, -(spanDays + 2))),
    toOn: formatIsoDate(addDays(atDate, 2)),
  };
}

/**
 * The state of the occurrence of `calendarEventId` at `atMs`, over the demo calendar store.
 * Answers exactly as the server port does: an event that is not found answers `none`; a cancelled
 * master (or a cancelled single event) answers `seriesEnded` at any time; a live single event
 * answers `none`; otherwise the occurrence spans decide.
 */
export function occurrenceAt(
  events: ReadonlyMap<string, CalendarEventRecord>,
  orgId: string | null,
  calendarEventId: string,
  atMs: number,
): OccurrenceState {
  const addressed = events.get(calendarEventId);
  if (!addressed || (orgId !== null && addressed.orgId !== orgId)) return { kind: 'none' };
  const master = events.get(addressed.seriesId ?? addressed.id);
  if (!master || (orgId !== null && master.orgId !== orgId)) return { kind: 'none' };

  if (master.cancelledAt !== null) return { kind: 'seriesEnded' };
  if (master.rrule === null) return { kind: 'none' };
  const start = seriesStartOf(master);
  if (!start) return { kind: 'none' };
  const parsed = parseRule(master.rrule, start, false, 'stored');
  if (!parsed.ok) return { kind: 'none' };

  const thisMeetingId = achillesMeetingId(master.conference);
  const replacedKeys = new Set<number>();
  const spans: OccurrenceSpan[] = [];
  let latestOpenExceptionEnd: number | null = null;
  for (const ev of events.values()) {
    if (ev.seriesId !== master.id || ev.recurrenceInstanceStart === null) continue;
    if (orgId !== null && ev.orgId !== orgId) continue;
    const keyMs = Date.parse(ev.recurrenceInstanceStart);
    if (!Number.isNaN(keyMs)) replacedKeys.add(keyMs);
    // An exception row whose conference no longer names this meeting is not this meeting's occurrence.
    if (thisMeetingId === null || achillesMeetingId(ev.conference) !== thisMeetingId) continue;
    const span = recordSpanMs(ev);
    if (!span) continue;
    if (ev.cancelledAt === null) {
      latestOpenExceptionEnd =
        latestOpenExceptionEnd === null ? span.endMs : Math.max(latestOpenExceptionEnd, span.endMs);
    }
    spans.push({ ...span, cancelled: ev.cancelledAt !== null });
  }

  for (const occ of expandRule(parsed.rule, start, expandWindow(start, atMs))) {
    if (replacedKeys.has(occurrenceKeyMs(occ))) continue;
    spans.push({ ...occurrenceSpanMs(occ), cancelled: false });
  }

  // "Last end" exists only for a bounded series, extended by a moved last occurrence that still
  // belongs to this meeting.
  const columnEnd = boundedLastEndMs(parsed.rule, start);
  const seriesLastEndMs =
    columnEnd === null
      ? null
      : latestOpenExceptionEnd === null
        ? columnEnd
        : Math.max(columnEnd, latestOpenExceptionEnd);
  return selectOccurrence(spans, seriesLastEndMs, atMs);
}

export type OccurrenceJoinError = 'meeting_occurrence_cancelled' | 'meeting_ended';

/**
 * The join decision over the answers at `nowMs` and, for a live session, at its `startedAtMs`:
 * 1. now is open -> allow; 2. the session's start was open -> allow (an overrunning session);
 * 3. the session's start was cancelled or ended -> refuse; 4. now is cancelled or ended -> refuse;
 * 5. otherwise (between occurrences) -> allow. A meeting that is not scheduled, or has no
 * calendar link, is never refused: the server precheck keys on the kind first.
 */
export function occurrenceJoinError(
  events: ReadonlyMap<string, CalendarEventRecord>,
  meeting: MeetingRecord,
  nowMs: number,
): OccurrenceJoinError | null {
  if (meeting.kind !== 'scheduled' || meeting.calendarEventId === null) return null;
  const now = occurrenceAt(events, meeting.orgId, meeting.calendarEventId, nowMs);
  if (now.kind === 'open') return null;
  if (meeting.status === 'live' && meeting.startedAtMs !== null) {
    const started = occurrenceAt(events, meeting.orgId, meeting.calendarEventId, meeting.startedAtMs);
    if (started.kind === 'open') return null;
    if (started.kind === 'cancelled') return 'meeting_occurrence_cancelled';
    if (started.kind === 'seriesEnded') return 'meeting_ended';
  }
  if (now.kind === 'cancelled') return 'meeting_occurrence_cancelled';
  if (now.kind === 'seriesEnded') return 'meeting_ended';
  return null;
}
