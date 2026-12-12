// Whether the series behind a scheduled meeting has ended, on the demo transport (door 1). This
// mirrors the server's `PgConferenceSeries::series_ended_impl`
// (crates/achilles-calendar/src/events/series.rs): one question about the whole series, which
// one cancelled occurrence never ends. The clock is a parameter: this file never reads
// `Date.now()` itself.
import { expandRule, parseRule, type Rule, type SeriesStart } from '../lib/rrule';
import { seriesStartOf } from './calendarSeriesRows';
import { resolveTimedSlot } from './calendarTime';
import type { CalendarEventRecord } from './calendarStore';

const DAY_MS = 86_400_000;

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

/**
 * Whether the series behind `calendarEventId` has ended at `atMs`, over the demo calendar store.
 * The event row gone (or its master gone) counts as ended; a cancelled master or single event
 * counts as ended; a single event that stands does not; only a bounded series finishes, extended
 * by a moved last occurrence that still belongs to this meeting.
 */
export function seriesEnded(
  events: ReadonlyMap<string, CalendarEventRecord>,
  orgId: string | null,
  calendarEventId: string,
  atMs: number,
): boolean {
  const addressed = events.get(calendarEventId);
  if (!addressed || (orgId !== null && addressed.orgId !== orgId)) return true;
  const master = addressed.seriesId !== null ? events.get(addressed.seriesId) : addressed;
  if (!master || (orgId !== null && master.orgId !== orgId)) return true;

  if (master.cancelledAt !== null) return true;

  // An exception row answers for itself, as a single event: gone or cancelled, a gone or
  // cancelled master, or a row no longer storing its own meeting link counts as ended.
  if (addressed.seriesId !== null) {
    if (addressed.cancelledAt !== null) return true;
    const conf = addressed.conference;
    const storesOwnLink =
      achillesMeetingId(conf) !== null && conf !== null && conf.occurrenceEventId === addressed.id;
    return !storesOwnLink;
  }

  if (master.rrule === null) return false;
  const start = seriesStartOf(master);
  if (!start) return false;
  const parsed = parseRule(master.rrule, start, false, 'stored');
  if (!parsed.ok) return false;

  const columnEndMs = boundedLastEndMs(parsed.rule, start);
  if (columnEndMs === null || atMs < columnEndMs) return false;

  // A moved last occurrence can end after the rule's last end: an open exception that still
  // names this meeting extends the series end.
  const thisMeetingId = achillesMeetingId(master.conference);
  let lastEndMs = columnEndMs;
  if (thisMeetingId !== null) {
    for (const ev of events.values()) {
      if (ev.seriesId !== master.id || ev.recurrenceInstanceStart === null || ev.cancelledAt !== null) continue;
      if (orgId !== null && ev.orgId !== orgId) continue;
      if (achillesMeetingId(ev.conference) !== thisMeetingId) continue;
      const span = recordSpanMs(ev);
      if (span) lastEndMs = Math.max(lastEndMs, span.endMs);
    }
  }
  return atMs >= lastEndMs;
}
