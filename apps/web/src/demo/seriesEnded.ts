// Whether the event or series behind a scheduled meeting has closed or expired, on the demo
// transport (door 1). Mirrors the server's `PgConferenceSeries`
// (crates/achilles-calendar/src/events/series.rs) and `ConferenceSchedule` / `apply_schedule`
// (crates/achilles-core/src/meetings.rs, crates/achilles-meetings/src/series_gate.rs): one
// cancelled occurrence never ends a series, and the clock is a parameter (`Date.now()` is never read).
import { expandRule, parseRule, type Rule, type SeriesStart } from '../lib/rrule';
import { seriesStartOf } from './calendarSeriesRows';
import { resolveTimedSlot } from './calendarTime';
import type { CalendarEventRecord } from './calendarStore';
import type { MeetingRecord } from './meetingsStore';

const DAY_MS = 86_400_000;

/** Post-event grace window (30 days = 720 hours in ms) during which past scheduled meetings stay joinable. */
export const MEETING_GRACE_MS = 30 * 24 * 3_600 * 1_000;

export type MeetingScheduleState = 'upcoming' | 'grace' | 'expired';

export type ConferenceSchedule =
  | { kind: 'closed' }
  | { kind: 'unbounded' }
  | { kind: 'ends_at'; endMs: number };

// Mirrors the server's `achilles_meeting_id`: a conference names a meeting only as an Achilles
// link carrying a join URL, so an exception whose conference was cleared or replaced is skipped.
function achillesMeetingId(conf: Record<string, unknown> | null): string | null {
  if (!conf || conf.provider !== 'achilles' || typeof conf.joinUrl !== 'string') return null;
  return typeof conf.meetingId === 'string' ? conf.meetingId : null;
}

/**
 * The end instant of one stored event or exception record. All-day records end at
 * `(endOn + 2 days) 00:00:00.000Z` everywhere to match `compute_recurrence_end_at` and cover
 * UTC-12..UTC+14.
 */
function eventEndMs(ev: CalendarEventRecord): number | null {
  if (ev.isAllDay) {
    if (!ev.endOn) return null;
    const endMs = Date.parse(`${ev.endOn}T00:00:00.000Z`) + 2 * DAY_MS;
    return Number.isNaN(endMs) ? null : endMs;
  }
  if (ev.endAtMs !== null) return ev.endAtMs;
  if (!ev.startLocal || !ev.timeZone || ev.durationMinutes === null) return null;
  const resolved = resolveTimedSlot(ev.startLocal, ev.timeZone, ev.durationMinutes);
  return resolved ? resolved.endAtMs : null;
}

/**
 * The bound a bounded series ends at: the last generated occurrence's end, or for all-day series
 * two days past `endOn` at UTC midnight — the server's `recurrence_end_at` column.
 */
function boundedLastEndMs(rule: Rule, start: SeriesStart): number | null {
  if (rule.count === null && rule.until === null) return null;
  const occs = expandRule(rule, start);
  const last = occs[occs.length - 1];
  if (!last) return null;
  if ('endAt' in last) return Date.parse(last.endAt);
  return Date.parse(`${last.endOn}T00:00:00.000Z`) + 2 * DAY_MS;
}

/** Computes the schedule boundary for a calendar event, exception, or series over the demo store. */
export function conferenceSchedule(
  events: ReadonlyMap<string, CalendarEventRecord>,
  orgId: string | null,
  calendarEventId: string,
): ConferenceSchedule {
  const addressed = events.get(calendarEventId);
  if (!addressed || (orgId !== null && addressed.orgId !== orgId)) return { kind: 'closed' };
  const master = addressed.seriesId !== null ? events.get(addressed.seriesId) : addressed;
  if (!master || (orgId !== null && master.orgId !== orgId) || master.cancelledAt !== null) {
    return { kind: 'closed' };
  }

  // An own-meeting exception row answers for itself, even when the parent series has no end.
  if (addressed.seriesId !== null) {
    if (addressed.cancelledAt !== null) return { kind: 'closed' };
    const conf = addressed.conference;
    const storesOwnLink =
      achillesMeetingId(conf) !== null && conf !== null && conf.occurrenceEventId === addressed.id;
    if (!storesOwnLink) return { kind: 'closed' };
    const endMs = eventEndMs(addressed);
    return endMs === null ? { kind: 'closed' } : { kind: 'ends_at', endMs };
  }

  if (master.rrule === null) {
    const endMs = eventEndMs(master);
    return endMs === null ? { kind: 'closed' } : { kind: 'ends_at', endMs };
  }

  const start = seriesStartOf(master);
  if (!start) return { kind: 'unbounded' };
  const parsed = parseRule(master.rrule, start, false, 'stored');
  if (!parsed.ok) return { kind: 'unbounded' };

  const columnEndMs = boundedLastEndMs(parsed.rule, start);
  if (columnEndMs === null) return { kind: 'unbounded' };

  // Standing exceptions carrying this series's meeting link extend the series end immediately,
  // even before `columnEndMs` is reached, and dropping or replacing the link reverts it.
  const thisMeetingId = achillesMeetingId(master.conference)?.toLowerCase() ?? null;
  let lastEndMs = columnEndMs;
  if (thisMeetingId !== null) {
    for (const ev of events.values()) {
      if (ev.seriesId !== master.id || ev.recurrenceInstanceStart === null || ev.cancelledAt !== null) continue;
      if (orgId !== null && ev.orgId !== orgId) continue;
      if (achillesMeetingId(ev.conference)?.toLowerCase() !== thisMeetingId) continue;
      const excEndMs = eventEndMs(ev);
      if (excEndMs !== null) lastEndMs = Math.max(lastEndMs, excEndMs);
    }
  }
  return { kind: 'ends_at', endMs: lastEndMs };
}

/**
 * Whether `calendarEventId` is closed or past its 30-day (720h) grace window at `atMs`.
 */
export function seriesEnded(
  events: ReadonlyMap<string, CalendarEventRecord>,
  orgId: string | null,
  calendarEventId: string,
  atMs: number,
): boolean {
  const schedule = conferenceSchedule(events, orgId, calendarEventId);
  switch (schedule.kind) {
    case 'closed':
      return true;
    case 'unbounded':
      return false;
    case 'ends_at':
      return atMs >= schedule.endMs + MEETING_GRACE_MS;
  }
}

/** Computes `scheduleState` and `expiresAt` for list and detail responses, matching `series_gate.rs`. */
export function meetingScheduleFields(
  events: ReadonlyMap<string, CalendarEventRecord>,
  meeting: MeetingRecord,
  atMs: number,
): { scheduleState: MeetingScheduleState | null; expiresAt: string | null } {
  if (
    meeting.kind !== 'scheduled' ||
    meeting.status === 'ended' ||
    meeting.cancelledAtMs !== null ||
    meeting.calendarEventId === null
  ) {
    return { scheduleState: null, expiresAt: null };
  }
  const schedule = conferenceSchedule(events, meeting.orgId, meeting.calendarEventId);
  if (schedule.kind !== 'ends_at') {
    return { scheduleState: null, expiresAt: null };
  }
  const expiresAtMs = schedule.endMs + MEETING_GRACE_MS;
  const scheduleState: MeetingScheduleState =
    atMs < schedule.endMs ? 'upcoming' : atMs < expiresAtMs ? 'grace' : 'expired';
  return { scheduleState, expiresAt: new Date(expiresAtMs).toISOString() };
}
