// Per-attendee answers and proposals on calendar events (docs/calendar-meetings.md "Calendar").
// A single event and an exception row keep their answers on their own attendee list. A series keeps
// one answer per attendee on its master; an answer to one occurrence without an exception is an
// override, stored here by the master's id and the occurrence key, and read over the master's answer.
import type { DemoStore } from './store';
import type { CalendarEventRecord, EventAttendeeRecord, RsvpStatus } from './calendarStore';
import type { SeriesRow } from './calendarSeriesRows';

export interface AttendeeAnswer {
  rsvp: RsvpStatus;
  proposedStartAt: string | null;
  proposedEndAt: string | null;
}

export type AnswerChange = Partial<Pick<AttendeeAnswer, 'rsvp' | 'proposedStartAt' | 'proposedEndAt'>>;

/** The answer an attendee record holds. Records made before proposals existed read as no proposal. */
export function answerOfAttendee(a: EventAttendeeRecord): AttendeeAnswer {
  return { rsvp: a.rsvp, proposedStartAt: a.proposedStartAt ?? null, proposedEndAt: a.proposedEndAt ?? null };
}

/** One answer with `change` applied. A later accepted answer clears the proposal; the others keep it. */
export function applyChange(current: AttendeeAnswer, change: AnswerChange): AttendeeAnswer {
  const rsvp = change.rsvp ?? current.rsvp;
  const next: AttendeeAnswer = {
    rsvp,
    proposedStartAt: current.proposedStartAt,
    proposedEndAt: current.proposedEndAt,
  };
  if ('proposedStartAt' in change) next.proposedStartAt = change.proposedStartAt ?? null;
  if ('proposedEndAt' in change) next.proposedEndAt = change.proposedEndAt ?? null;
  if (rsvp === 'accepted' && !('proposedStartAt' in change) && !('proposedEndAt' in change)) {
    next.proposedStartAt = null;
    next.proposedEndAt = null;
  }
  return next;
}

export function sameAnswer(a: AttendeeAnswer, b: AttendeeAnswer): boolean {
  return a.rsvp === b.rsvp && a.proposedStartAt === b.proposedStartAt && a.proposedEndAt === b.proposedEndAt;
}

function overridesOf(store: DemoStore, masterId: string, key: string): Map<string, AttendeeAnswer> | undefined {
  return store.calendar.occurrenceAnswers.get(masterId)?.get(key);
}

/** The answer each attendee gives on a row: an occurrence reads its overrides over the master's answers. */
export function rowAnswers(
  store: DemoStore,
  row: Pick<SeriesRow, 'event' | 'occurrence' | 'key'>,
): Map<string, AttendeeAnswer> {
  const overrides = row.occurrence && row.key !== null ? overridesOf(store, row.event.id, row.key) : undefined;
  const out = new Map<string, AttendeeAnswer>();
  for (const a of row.event.attendees) {
    out.set(a.userId, overrides?.get(a.userId) ?? answerOfAttendee(a));
  }
  return out;
}

export function answerForRow(
  store: DemoStore,
  row: Pick<SeriesRow, 'event' | 'occurrence' | 'key'>,
  userId: string,
): AttendeeAnswer | null {
  return rowAnswers(store, row).get(userId) ?? null;
}

function exceptionsOf(store: DemoStore, masterId: string): CalendarEventRecord[] {
  return [...store.calendar.events.values()].filter((e) => e.seriesId === masterId);
}

/** Writes `change` for one user onto an attendee list. Returns the answer before and after, or null for a non-attendee. */
function writeAttendee(
  rec: CalendarEventRecord,
  userId: string,
  change: AnswerChange,
): { before: AttendeeAnswer; after: AttendeeAnswer } | null {
  const attendee = rec.attendees.find((a) => a.userId === userId);
  if (!attendee) return null;
  const before = answerOfAttendee(attendee);
  const after = applyChange(before, change);
  attendee.rsvp = after.rsvp;
  attendee.proposedStartAt = after.proposedStartAt;
  attendee.proposedEndAt = after.proposedEndAt;
  return { before, after };
}

/** Writes an answer or proposal on a single event or an exception row. */
export function writeRecordAnswer(
  rec: CalendarEventRecord,
  userId: string,
  change: AnswerChange,
): { before: AttendeeAnswer; after: AttendeeAnswer } | null {
  return writeAttendee(rec, userId, change);
}

/**
 * Writes a whole-series answer. A whole-series proposal writes the master only, matching the server's
 * `apply_to_single_row(master)` for proposals. A whole-series RSVP writes the master and each live
 * exception attendee, drops every per-occurrence override of that user so each occurrence falls back
 * to its own row, matching `apply_rsvp_to_whole_series`.
 */
export function writeSeriesAnswer(
  store: DemoStore,
  master: CalendarEventRecord,
  userId: string,
  change: AnswerChange,
): { before: AttendeeAnswer; after: AttendeeAnswer } | null {
  const result = writeAttendee(master, userId, change);
  if (!result) return null;
  if ('proposedStartAt' in change || 'proposedEndAt' in change) return result;
  for (const ex of exceptionsOf(store, master.id)) {
    if (ex.cancelledAt !== null) continue;
    writeAttendee(ex, userId, change);
  }
  const byKey = store.calendar.occurrenceAnswers.get(master.id);
  if (byKey) {
    for (const key of [...byKey.keys()]) {
      const byUser = byKey.get(key)!;
      byUser.delete(userId);
      if (byUser.size === 0) byKey.delete(key);
    }
    if (byKey.size === 0) store.calendar.occurrenceAnswers.delete(master.id);
  }
  return result;
}

/** Writes an answer or proposal on one occurrence that has no exception. */
export function writeOccurrenceAnswer(
  store: DemoStore,
  master: CalendarEventRecord,
  key: string,
  userId: string,
  change: AnswerChange,
): { before: AttendeeAnswer; after: AttendeeAnswer } | null {
  const before = rowAnswers(store, { event: master, occurrence: true, key }).get(userId);
  if (!before) return null;
  const after = applyChange(before, change);
  let byKey = store.calendar.occurrenceAnswers.get(master.id);
  if (!byKey) {
    byKey = new Map();
    store.calendar.occurrenceAnswers.set(master.id, byKey);
  }
  let byUser = byKey.get(key);
  if (!byUser) {
    byUser = new Map();
    byKey.set(key, byUser);
  }
  byUser.set(userId, after);
  return { before, after };
}

/**
 * An exception takes over the answers its occurrence had: each override for that key moves onto the
 * exception's attendees, and the override is dropped.
 */
export function adoptOccurrenceAnswers(store: DemoStore, masterId: string, key: string, exception: CalendarEventRecord): void {
  const byKey = store.calendar.occurrenceAnswers.get(masterId);
  const overrides = byKey?.get(key);
  if (!byKey || !overrides) return;
  for (const [userId, answer] of overrides) {
    const attendee = exception.attendees.find((a) => a.userId === userId);
    if (!attendee) continue;
    attendee.rsvp = answer.rsvp;
    attendee.proposedStartAt = answer.proposedStartAt;
    attendee.proposedEndAt = answer.proposedEndAt;
  }
  byKey.delete(key);
}

/** A `following` split moves the overrides of the occurrences it takes to the new series. */
export function moveOccurrenceAnswers(
  store: DemoStore,
  fromMasterId: string,
  toMasterId: string,
  shouldMove: (key: string) => boolean,
): void {
  const from = store.calendar.occurrenceAnswers.get(fromMasterId);
  if (!from) return;
  for (const key of [...from.keys()]) {
    if (!shouldMove(key)) continue;
    const moved = from.get(key)!;
    from.delete(key);
    let to = store.calendar.occurrenceAnswers.get(toMasterId);
    if (!to) {
      to = new Map();
      store.calendar.occurrenceAnswers.set(toMasterId, to);
    }
    to.set(key, moved);
  }
}
