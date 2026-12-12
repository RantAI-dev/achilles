// "Add Achilles Meeting" for calendar events (docs/calendar-meetings.md "Calendar"). A meeting is made by the
// server, never by the client: the organizer posts to the event, the demo provisions a meeting in the demo
// meetings store, and every occurrence of the series shows its link. Cancelling the event or clearing the link ends it.
import { publishMeetingRosterChangedToAll, publishMeetingStatusChanged } from '../meetingStatusEvents';
import type { DemoStore } from '../store';
import type { MeetingParticipantRecord, MeetingRecord } from '../meetingsStore';
import { type CalendarEventRecord, newCalendarId, parseCalendarPathUuid, requireCalendarCaller } from '../calendarStore';
import { hasRule, isExceptionRecord } from '../calendarSeriesRows';
import { errorResponse, type FieldError, fieldError, jsonResponse, noContentResponse } from '../http';
import type { RequestContext } from './auth';
import { canSeeEvent } from './calendarRsvp';

/** The origin the demo puts in join links; the same origin the server's test web origin uses. */
const MEETING_ORIGIN = 'http://web.allowed.test';

export function conferenceMeetingId(conf: Record<string, unknown> | null | undefined): string | null {
  return conf && typeof conf.meetingId === 'string' ? conf.meetingId : null;
}

/**
 * A client may not write a conference that names a meetingId. Sending back the link already stored on the
 * event is allowed, so an edit that keeps the link still passes.
 */
export function forgedConferenceError(raw: unknown, current: Record<string, unknown> | null): FieldError | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('meetingId' in raw)) return null;
  if (current && (raw as Record<string, unknown>).meetingId === current.meetingId) return null;
  return fieldError('/conference', 'invalid', 'A conference cannot name a meetingId. Use Add Achilles Meeting.');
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
    livekitRoomName: `m_${meetingId}`,
    reapEpoch: 0,
    startedAtMs: null,
    emptySinceMs: null,
    endedAt: null,
    endReason: null,
    createdAt: now,
    createdOrder: store.meetings.nextOrder(),
    updatedAt: now,
    participants,
  };
  store.meetings.meetings.set(meetingId, meeting);
  publishMeetingStatusChanged(store, meeting);
  return { provider: 'achilles', meetingId, joinUrl: `${MEETING_ORIGIN}/meetings/${meetingId}` };
}

/** Ends a demo meeting for good: live meetings close, idle ones end at once. */
export function endEventMeeting(store: DemoStore, meetingId: string): void {
  const meeting = store.meetings.meetings.get(meetingId);
  if (!meeting || meeting.status === 'ended') return;
  const nowMs = store.meetings.nowMs();
  if (meeting.status === 'live' && meeting.kind !== 'scheduled') {
    store.meetings.closeMeeting(meeting, 'host_ended', nowMs);
  } else {
    // The server's conference cancel ends a scheduled meeting for good too (conference.rs
    // cancel_impl); only a host end or a reap returns a scheduled meeting to idle.
    if (meeting.status === 'live') {
      for (const p of meeting.participants) {
        p.livekitSid = null;
        p.connectedAtMs = null;
      }
      meeting.reapEpoch += 1;
    }
    meeting.status = 'ended';
    meeting.endedAt = new Date(nowMs).toISOString();
    meeting.endReason = 'host_ended';
    meeting.updatedAt = meeting.endedAt;
    publishMeetingStatusChanged(store, meeting);
  }
  store.meetings.emitHostAction(meeting.id, { kind: 'end' });
}

/** Adds attendees who joined the event since the meeting was made to its roster. */
function syncRoster(store: DemoStore, rec: CalendarEventRecord, meetingId: string): void {
  const meeting = store.meetings.meetings.get(meetingId);
  if (!meeting || meeting.status === 'ended') return;
  let addedAny = false;
  for (const a of rec.attendees) {
    if (a.userId === rec.organizerId || meeting.participants.some((p) => p.userId === a.userId)) continue;
    addedAny = true;
    meeting.participants.push({
      id: newCalendarId(),
      orgId: rec.orgId,
      userId: a.userId,
      role: 'participant',
      admissionState: 'admitted',
      livekitSid: null,
      connectedAtMs: null,
    });
  }
  meeting.updatedAt = store.nowIso();
  if (addedAny) publishMeetingRosterChangedToAll(store, meeting);
}

/**
 * After a write to an event: a cancelled event ends its meeting, a cleared link ends the meeting it had, and
 * an event that keeps its link takes new attendees onto the roster. Exception rows never own a meeting.
 */
export function syncEventConference(store: DemoStore, eventId: string, previousMeetingId: string | null): void {
  const rec = store.calendar.events.get(eventId);
  if (!rec || isExceptionRecord(rec)) return;
  const current = conferenceMeetingId(rec.conference);
  if (rec.cancelledAt !== null) {
    if (previousMeetingId !== null) endEventMeeting(store, previousMeetingId);
    return;
  }
  if (previousMeetingId !== null && previousMeetingId !== current) {
    endEventMeeting(store, previousMeetingId);
    for (const ex of exceptionsOf(store, rec.id)) {
      if (conferenceMeetingId(ex.conference) === previousMeetingId) ex.conference = rec.conference ? { ...rec.conference } : null;
    }
  }
  if (current !== null) syncRoster(store, rec, current);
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
    const conference = provisionMeeting(ctx.store, event);
    event.conference = conference;
    if (hasRule(event)) {
      for (const ex of exceptionsOf(ctx.store, event.id)) ex.conference = { ...conference };
    }
    event.updatedAt = ctx.store.nowIso();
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

  const meetingId = conferenceMeetingId(event.conference);
  if (meetingId !== null) {
    endEventMeeting(ctx.store, meetingId);
    event.conference = null;
    for (const ex of exceptionsOf(ctx.store, event.id)) {
      if (conferenceMeetingId(ex.conference) === meetingId) ex.conference = null;
    }
    event.updatedAt = ctx.store.nowIso();
    ctx.store.audit(auth.caller.orgId, 'calendar.conference_removed', 'calendar_event', event.id);
  }
  return noContentResponse(ctx.requestId);
}
