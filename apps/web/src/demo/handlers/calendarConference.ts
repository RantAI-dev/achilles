// "Add Achilles Meeting" for calendar events (docs/calendar-meetings.md "Calendar"). A meeting is made by the
// server, never by the client: the organizer posts to the event, the demo provisions a meeting in the demo
// meetings store, and every occurrence of the series shows its link. Clearing the link ends the meeting;
// cancelling the event ends an idle one and lets a live one run to its own end.
import { syncRunningSession } from '../meetingSessions';
import { publishMeetingStatusChanged } from '../meetingStatusEvents';
import type { DemoStore } from '../store';
import type { MeetingParticipantRecord, MeetingRecord } from '../meetingsStore';
import { type CalendarEventRecord, newCalendarId, parseCalendarPathUuid, requireCalendarCaller } from '../calendarStore';
import { expandRule, parseRule, type Occurrence } from '../../lib/rrule';
import { formatIsoInstant } from '../../lib/rrule/date';
import { adoptOccurrenceAnswers } from '../calendarAnswers';
import { exceptionRecordOf, hasRule, isExceptionRecord, occurrenceKey, seriesStartOf, wallClockIn } from '../calendarSeriesRows';
import { parseRfc3339Instant } from '../calendarTime';
import { errorResponse, type FieldError, fieldError, jsonResponse, noContentResponse, parseRawQuery } from '../http';
import type { RequestContext } from './auth';
import { isAchillesConference, sameConference } from './calendarEventsValidate';
import { achillesLinkOf, applyFamilyDiff, isOwnAchillesLink, snapshotFamily } from './calendarSeriesMeetings';
import { canSeeEvent } from './calendarRsvp';

/** The origin the demo puts in join links; the same origin the server's test web origin uses. */
const MEETING_ORIGIN = 'http://web.allowed.test';

export function conferenceMeetingId(conf: Record<string, unknown> | null | undefined): string | null {
  return conf && typeof conf.meetingId === 'string' ? conf.meetingId : null;
}

/**
 * A client may not write a conference that names a meetingId or an occurrenceEventId. Sending back a
 * link already stored where the edit lands is allowed, compared as a whole object, so an edit that
 * keeps the link still passes.
 */
export function forgedConferenceErrorFor(
  raw: unknown,
  allowed: readonly (Record<string, unknown> | null | undefined)[],
): FieldError | null {
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    (!('meetingId' in raw) && !('occurrenceEventId' in raw))
  ) {
    return null;
  }
  if (allowed.some((value) => value && sameConference(raw, value))) return null;
  return fieldError(
    '/conference',
    'invalid',
    'A conference cannot name a meetingId or occurrenceEventId. Use Add Achilles Meeting.',
  );
}

export function forgedConferenceError(raw: unknown, current: Record<string, unknown> | null): FieldError | null {
  return forgedConferenceErrorFor(raw, [current]);
}

/** The meeting an Achilles link names, or null for any other conference value. */
export function achillesMeetingIdOf(conf: Record<string, unknown> | null | undefined): string | null {
  return isAchillesConference(conf) ? (conf as Record<string, unknown>).meetingId as string : null;
}

function exceptionsOf(store: DemoStore, masterId: string): CalendarEventRecord[] {
  return [...store.calendar.events.values()].filter((e) => e.seriesId === masterId);
}

/** Creates the demo meeting for an event: the organizer hosts, and each other attendee is a participant. */
export function provisionMeeting(store: DemoStore, rec: CalendarEventRecord): Record<string, unknown> {
  const meetingId = newCalendarId();
  const now = store.nowIso();
  const participant = (userId: string, role: 'host' | 'participant'): MeetingParticipantRecord => ({
    id: newCalendarId(),
    orgId: rec.orgId,
    userId,
    role,
    admissionState: 'admitted',
    livekitSid: null,
    connectedAtMs: null,
    sessions: new Map(),
  });
  const participants = [participant(rec.organizerId, 'host')];
  for (const a of rec.attendees) {
    if (a.userId !== rec.organizerId) participants.push(participant(a.userId, 'participant'));
  }
  const meeting: MeetingRecord = {
    id: meetingId,
    orgId: rec.orgId,
    hostOrgId: rec.orgId,
    kind: 'scheduled',
    status: 'idle',
    title: rec.title,
    hostId: rec.organizerId,
    calendarEventId: rec.id,
    conversationId: null,
    isLobbyEnabled: false,
    isLocked: false,
    isChatEnabled: true,
    livekitRoomName: `m_${meetingId}`,
    reapEpoch: 0,
    sessionNumber: 0,
    sessionOpenedAtMs: null,
    startedAtMs: null,
    emptySinceMs: null,
    cancelledAtMs: null,
    endedAt: null,
    endReason: null,
    createdAt: now,
    createdOrder: store.meetings.nextOrder(),
    updatedAt: now,
    participants,
  };
  store.meetings.meetings.set(meetingId, meeting);
  syncRunningSession(meeting);
  publishMeetingStatusChanged(store, meeting);
  return { provider: 'achilles', meetingId, joinUrl: `${MEETING_ORIGIN}/meetings/${meetingId}` };
}

/** Ends an idle meeting at once, with no room to close. `markCancelled` stamps the calendar-cancel mark. */
function endIdleMeetingNow(store: DemoStore, meeting: MeetingRecord, markCancelled: boolean): void {
  const nowMs = store.meetings.nowMs();
  if (markCancelled) meeting.cancelledAtMs = nowMs;
  meeting.status = 'ended';
  meeting.endedAt = new Date(nowMs).toISOString();
  meeting.endReason = 'host_ended';
  meeting.updatedAt = meeting.endedAt;
  syncRunningSession(meeting);
  publishMeetingStatusChanged(store, meeting);
}

/** Ends a demo meeting for good: live meetings close, idle ones end at once. */
export function endEventMeeting(store: DemoStore, meetingId: string): void {
  const meeting = store.meetings.meetings.get(meetingId);
  if (!meeting || meeting.status === 'ended') return;
  const nowMs = store.meetings.nowMs();
  if (meeting.status === 'live') {
    // As the server's conference cancel does (conference.rs cancel_impl).
    store.meetings.closeMeeting(meeting, 'host_ended', nowMs, true);
  } else {
    endIdleMeetingNow(store, meeting, false);
  }
  store.meetings.emitHostAction(meeting.id, { kind: 'end' });
}

/**
 * The calendar cancel of a whole event or series, as the server's `event_cancelled` does: a live
 * meeting runs on untouched apart from the mark (no status event, room or roster change), which
 * makes its eventual close end it for good; an idle one ends at once with the mark; an ended one
 * is left alone. A repeat cancel changes nothing.
 */
export function eventCancelledMeeting(store: DemoStore, meetingId: string): void {
  const meeting = store.meetings.meetings.get(meetingId);
  if (!meeting || meeting.status === 'ended') return;
  if (meeting.status === 'live') {
    if (meeting.cancelledAtMs === null) {
      meeting.cancelledAtMs = store.meetings.nowMs();
      meeting.updatedAt = new Date(meeting.cancelledAtMs).toISOString();
    }
    return;
  }
  endIdleMeetingNow(store, meeting, true);
  store.meetings.emitHostAction(meeting.id, { kind: 'end' });
}

function notFoundOrDenied(ctx: RequestContext, caller: { userId: string; orgId: string; role: string }, rec: CalendarEventRecord) {
  if (!canSeeEvent(ctx.store, caller, rec)) return errorResponse('not_found', ctx.requestId);
  return errorResponse('permission_denied', ctx.requestId, { message: 'Only the organizer can change the Achilles Meeting.' });
}

export function handleAddConference(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const idRes = parseCalendarPathUuid('eventId', ctx.params.eventId);
  if (!idRes.ok) return errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] });

  const event = ctx.store.calendar.events.get(idRes.id);
  if (!event || event.orgId !== auth.caller.orgId || !canSeeEvent(ctx.store, auth.caller, event)) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (event.organizerId !== auth.caller.userId) return notFoundOrDenied(ctx, auth.caller, event);
  // Exception-row and out-of-office refusal first (400 on eventId), then cancellation (409),
  // matching the server's guard order in conference.rs add_conference.
  if (isExceptionRecord(event) || event.kind === 'ooo') {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('eventId', 'invalid', 'Cannot attach an Achilles meeting to this event.')],
    });
  }
  if (event.cancelledAt !== null) {
    return errorResponse('conflict', ctx.requestId, { message: 'Cancelled events cannot attach an Achilles meeting.' });
  }

  if (conferenceMeetingId(event.conference) === null) {
    const before = snapshotFamily(ctx.store, event.id);
    const masterBefore = event.conference;
    const conference = provisionMeeting(ctx.store, event);
    event.conference = conference;
    if (hasRule(event)) {
      // Rows holding the master's old value follow, and so do rows naming any Achilles meeting (a
      // tombstone can still name an earlier, ended one); other-provider rows stay as they are.
      for (const ex of exceptionsOf(ctx.store, event.id)) {
        if (ex.kind === 'ooo') continue;
        // An occurrence's own meeting stays on its occurrence; the series meeting skips it.
        if (isOwnAchillesLink(ex.conference, ex.id)) continue;
        if (sameConference(ex.conference, masterBefore) || isAchillesConference(ex.conference)) {
          ex.conference = { ...conference };
        }
      }
    }
    event.updatedAt = ctx.store.nowIso();
    // The first roster is the computed union, so occurrence invitees are on it from the start.
    applyFamilyDiff(ctx.store, before, snapshotFamily(ctx.store, event.id));
  }
  ctx.store.audit(auth.caller.orgId, 'calendar.conference_added', 'calendar_event', event.id);
  const tz = ctx.store.calendar.resolveProjectionTimeZone(ctx.store, auth.caller.orgId, auth.caller.userId);
  return jsonResponse(ctx.store.calendar.toEventResponse(ctx.store, event, tz), 200, ctx.requestId);
}

export function handleRemoveConference(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const idRes = parseCalendarPathUuid('eventId', ctx.params.eventId);
  if (!idRes.ok) return errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] });

  const event = ctx.store.calendar.events.get(idRes.id);
  if (!event || event.orgId !== auth.caller.orgId || !canSeeEvent(ctx.store, auth.caller, event)) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (event.organizerId !== auth.caller.userId) return notFoundOrDenied(ctx, auth.caller, event);
  // Exception-row and out-of-office refusal first (400 on eventId), then cancellation (409),
  // matching the server's guard order in conference.rs remove_conference.
  if (isExceptionRecord(event) || event.kind === 'ooo') {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('eventId', 'invalid', 'Cannot remove an Achilles meeting from this event.')],
    });
  }
  if (event.cancelledAt !== null) {
    return errorResponse('conflict', ctx.requestId, { message: 'Cancelled events cannot remove an Achilles meeting.' });
  }

  const meetingId = achillesMeetingIdOf(event.conference);
  if (meetingId !== null) {
    endEventMeeting(ctx.store, meetingId);
    event.conference = null;
    for (const ex of exceptionsOf(ctx.store, event.id)) {
      if (achillesMeetingIdOf(ex.conference) === meetingId) ex.conference = null;
    }
    event.updatedAt = ctx.store.nowIso();
    ctx.store.audit(auth.caller.orgId, 'calendar.conference_removed', 'calendar_event', event.id);
  }
  return noContentResponse(ctx.requestId);
}

/** The occurrence a series rule generates at `keyMs`, or null when it generates none there. */
function occurrenceAt(master: CalendarEventRecord, keyMs: number): Occurrence | null {
  const start = seriesStartOf(master);
  if (!start || !hasRule(master)) return null;
  const parsed = parseRule(master.rrule, start, false, 'stored');
  if (!parsed.ok) return null;
  const window =
    start.kind === 'timed'
      ? { fromAt: formatIsoInstant(keyMs - 1), toAt: formatIsoInstant(keyMs + 1) }
      : { fromOn: new Date(keyMs).toISOString().slice(0, 10), toOn: new Date(keyMs + 86_400_000).toISOString().slice(0, 10) };
  const key = formatIsoInstant(keyMs);
  return expandRule(parsed.rule, start, window).find((o) => occurrenceKey(o) === key) ?? null;
}

/** Shifts a record's times onto the slot its occurrence occupies in the series. */
function shiftRecordToOccurrence(rec: CalendarEventRecord, master: CalendarEventRecord, occ: Occurrence, keyMs: number): void {
  if ('startAt' in occ) {
    rec.startLocal = master.timeZone ? wallClockIn(keyMs, master.timeZone) : rec.startLocal;
    rec.startAt = occ.startAt;
    rec.endAt = occ.endAt;
    rec.startAtMs = Date.parse(occ.startAt);
    rec.endAtMs = Date.parse(occ.endAt);
    rec.startOn = null;
    rec.endOn = null;
  } else {
    rec.startLocal = null;
    rec.timeZone = null;
    rec.durationMinutes = null;
    rec.startAt = null;
    rec.endAt = null;
    rec.startAtMs = null;
    rec.endAtMs = null;
    rec.startOn = occ.startOn;
    rec.endOn = occ.endOn;
  }
}

/**
 * Turns the meeting on for one occurrence of a series (`POST .../conference/occurrence`): the
 * occurrence carries the series meeting when the master has one, and its own meeting otherwise.
 * An occurrence that already carries an Achilles link answers 200 with it and makes nothing.
 */
export function handleAddOccurrenceConference(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const idRes = parseCalendarPathUuid('eventId', ctx.params.eventId);
  if (!idRes.ok) return errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] });

  const event = ctx.store.calendar.events.get(idRes.id);
  if (!event || event.orgId !== auth.caller.orgId || !canSeeEvent(ctx.store, auth.caller, event)) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (event.organizerId !== auth.caller.userId) return notFoundOrDenied(ctx, auth.caller, event);
  if (isExceptionRecord(event) || !hasRule(event)) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('eventId', 'invalid', 'Cannot attach an Achilles meeting to this event.')],
    });
  }

  const rawKey = parseRawQuery(ctx.rawQuery).values.get('instanceStart');
  const keyMs = rawKey === undefined ? null : parseRfc3339Instant(rawKey);
  const occ = keyMs !== null ? occurrenceAt(event, keyMs) : null;
  if (keyMs === null || occ === null) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('instanceStart', rawKey === undefined ? 'required' : 'invalid', 'instanceStart must name an occurrence of this series.')],
    });
  }
  const key = formatIsoInstant(keyMs);
  const existing = exceptionsOf(ctx.store, event.id).find((e) => e.recurrenceInstanceStart === key);
  if (event.cancelledAt !== null || (existing !== undefined && existing.cancelledAt !== null)) {
    return errorResponse('conflict', ctx.requestId, { message: 'Cancelled events cannot attach an Achilles meeting.' });
  }
  if (existing?.kind === 'ooo' || event.kind === 'ooo') {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('eventId', 'invalid', 'Cannot attach an Achilles meeting to this event.')],
    });
  }

  const tz = ctx.store.calendar.resolveProjectionTimeZone(ctx.store, auth.caller.orgId, auth.caller.userId);
  const respond = (rec: CalendarEventRecord) =>
    jsonResponse(ctx.store.calendar.toEventResponse(ctx.store, rec, tz), 200, ctx.requestId);
  const now = ctx.store.nowIso();
  const before = snapshotFamily(ctx.store, event.id);

  if (existing && achillesLinkOf(existing.conference) !== null) {
    return respond(existing);
  }
  if (achillesLinkOf(event.conference) !== null) {
    if (existing) {
      existing.conference = event.conference ? { ...event.conference } : null;
      existing.updatedAt = now;
      applyFamilyDiff(ctx.store, before, snapshotFamily(ctx.store, event.id));
      ctx.store.audit(auth.caller.orgId, 'calendar.conference_added', 'calendar_event', existing.id);
      return respond(existing);
    }
    const view: CalendarEventRecord = {
      ...event,
      attendees: event.attendees.map((a) => ({ ...a })),
      conference: event.conference ? { ...event.conference } : null,
      seriesId: event.id,
      recurrenceInstanceStart: key,
      cancelledAt: null,
      cancelledBy: null,
    };
    shiftRecordToOccurrence(view, event, occ, keyMs);
    return respond(view);
  }

  let rec = existing;
  if (!rec) {
    rec = exceptionRecordOf(event, key, newCalendarId(), newCalendarId(), now);
    shiftRecordToOccurrence(rec, event, occ, keyMs);
    adoptOccurrenceAnswers(ctx.store, event.id, key, rec);
  }
  const link = provisionMeeting(ctx.store, rec);
  rec.conference = { ...link, occurrenceEventId: rec.id };
  rec.updatedAt = now;
  if (!existing) ctx.store.calendar.events.set(rec.id, rec);
  applyFamilyDiff(ctx.store, before, snapshotFamily(ctx.store, event.id));
  ctx.store.audit(auth.caller.orgId, 'calendar.conference_added', 'calendar_event', rec.id);
  return respond(rec);
}
