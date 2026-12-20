// Create, read, edit and cancel of calendar events (docs/calendar-meetings.md "Calendar"). Series edits by
// scope go to calendarEventsSeries.ts; the window read is in calendarEventsList.ts.
import {
  type CalendarEventRecord,
  type EventAttendeeRecord,
  isUserInTeam,
  newCalendarId,
  parseCalendarPathUuid,
  requireCalendarCaller,
} from '../calendarStore';
import { errorResponse, fieldError, type FieldError, jsonResponse, noContentResponse, parseRawQuery, parseUuid, readJsonObject } from '../http';
import { stableJsonString } from '../chatStoreCards';
import { IDEMPOTENCY_KEY_MESSAGE, readOptionalIdempotencyKey } from './idempotencyKey';
import type { RequestContext } from './auth';
import {
  collectEventUnknownFields,
  EVENT_BODY_KEYS,
  MAX_EVENTS_BODY_BYTES,
  rejectCalendarBody,
  sameConference,
  validateEventInput,
} from './calendarEventsValidate';
import {
  applyValidated,
  type Caller,
  checkEventReferences,
  occurrenceSpans,
  parseRuleField,
  patchInput,
  roomClashes,
  seriesStartOf,
  singleSpan,
} from './calendarEventsShared';
import { guestDeniedRefusal, guestRawBodyRefusal, guestRoomBaselineRefusal, patchRoomBookingRefusal } from './calendarGuestGuard';
import { handleSeriesDelete, handleSeriesPatch } from './calendarEventsSeries';
import { hasRule, isExceptionRecord } from '../calendarSeriesRows';
import { forgedConferenceError } from './calendarConference';
import { applyFamilyDiff, snapshotFamily, snapshotFamilyForEvent } from './calendarSeriesMeetings';

export { handleListEvents } from './calendarEventsList';

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

function hasEventAccess(ctx: RequestContext, caller: { userId: string; orgId: string; role: string }, event: CalendarEventRecord): boolean {
  if (event.orgId !== caller.orgId) return false;
  if (event.organizerId === caller.userId) return true;
  if (event.attendees.some((a) => a.userId === caller.userId)) return true;
  if (caller.role === 'guest') return false;
  if (event.layer === 'rooms') return true;
  if (event.layer === 'team' && event.visibility === 'default' && event.teamId) {
    return isUserInTeam(ctx.store, caller.orgId, event.teamId, caller.userId);
  }
  return false;
}

function checkGuestEventGuard(
  ctx: RequestContext,
  caller: { userId: string; orgId: string; role: string },
  obj: Record<string, unknown>
): Response | null {
  if (caller.role !== 'guest') return null;
  if (('roomId' in obj && obj.roomId !== null) || obj.layer === 'rooms') {
    // As the server (events/service.rs): the room the body books when it is a valid, non-nil UUID,
    // the nil id (no object; the fixtures read it as null) otherwise.
    const parsed = typeof obj.roomId === 'string' ? parseUuid(obj.roomId) : null;
    const objectId = parsed !== null && parsed !== ZERO_UUID ? parsed : ZERO_UUID;
    ctx.store.audit(caller.orgId, 'calendar.room_booking_blocked', 'meeting_room', objectId, { operation: 'event_create' });
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (obj.layer === 'team' || ('teamId' in obj && obj.teamId !== null)) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (Array.isArray(obj.attendeeIds) && obj.attendeeIds.some((id) => id !== caller.userId)) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  return null;
}

export async function handleCreateEvent(ctx: RequestContext): Promise<Response> {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;

  const rejected = rejectCalendarBody(ctx.init, ctx.requestId, MAX_EVENTS_BODY_BYTES);
  if (rejected) return rejected;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'Request body must be a JSON object.' });
  }

  const guestErr = checkGuestEventGuard(ctx, auth.caller, obj);
  if (guestErr) return guestErr;

  // Every 400 the create can refuse is collected before any reference lookup, so a retry of a
  // completed create replays (or conflicts) instead of failing on references that changed
  // since: the room archived, an attendee deactivated between the lost reply and the retry.
  const errors: FieldError[] = [];
  const forged = forgedConferenceError(obj.conference, null);
  if (forged) errors.push(forged);

  const unknownErrs = collectEventUnknownFields(obj);
  const validated = validateEventInput(
    {
      title: obj.title,
      layer: obj.layer,
      teamId: obj.teamId,
      kind: obj.kind,
      showAs: obj.showAs,
      visibility: obj.visibility,
      description: obj.description,
      location: obj.location,
      color: obj.color,
      roomId: obj.roomId,
      conference: obj.conference,
      reminderMinutes: obj.reminderMinutes,
      agendaDocId: obj.agendaDocId,
      attendeeIds: obj.attendeeIds,
      isAllDay: obj.isAllDay,
      startLocal: obj.startLocal,
      timeZone: obj.timeZone,
      durationMinutes: obj.durationMinutes,
      startOn: obj.startOn,
      endOn: obj.endOn,
    },
    unknownErrs
  );

  if (!validated.ok) errors.push(...validated.errors);

  let ruleText: string | null = null;
  let ruleSpans: { startAtMs: number; endAtMs: number }[] | null = null;
  if (validated.ok && obj.rrule !== undefined && obj.rrule !== null) {
    const start = seriesStartOf(validated.value);
    const parsed = start ? parseRuleField(obj.rrule, start, validated.value.roomId !== null) : null;
    if (!parsed) {
      errors.push(fieldError('/startLocal', 'required', 'startLocal is required.'));
    } else if (!parsed.ok) {
      errors.push(...parsed.errors);
    } else {
      ruleText = parsed.text;
      ruleSpans = occurrenceSpans(parsed.rule, start!);
    }
  }

  const idempotencyKey = readOptionalIdempotencyKey(ctx.init.headers);
  if (idempotencyKey.status === 'invalid') {
    errors.push(fieldError('Idempotency-Key', 'invalid', IDEMPOTENCY_KEY_MESSAGE));
  }

  if (errors.length > 0 || !validated.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }
  const v = validated.value;
  const spans = ruleSpans ?? singleSpan(v);

  // A completed create under this key replays (or conflicts) before references and room holds
  // are judged again: what it booked then is what a retry must not book twice.
  let canonicalBody: string | null = null;
  if (idempotencyKey.status === 'valid') {
    const callerId = auth.caller.userId.toLowerCase();
    const attendees = [
      ...new Set(v.attendeeIds.map((id) => id.toLowerCase()).filter((id) => id !== callerId)),
    ].sort();
    canonicalBody = stableJsonString([
      'calendar_event_create', 1, v.title, v.description.trim(), v.location, v.layer, v.teamId,
      v.kind, v.showAs, v.visibility, v.color, v.roomId, v.agendaDocId, v.conference, attendees,
      v.isAllDay, v.startLocal, v.timeZone, v.durationMinutes, v.startOn, v.endOn, ruleText,
      v.reminderMinutes,
    ]);
    const hit = ctx.store.idempotency.lookup(
      auth.caller.orgId, auth.caller.userId, 'calendar_event_create', idempotencyKey.key,
      canonicalBody, ctx.store.nowMs()
    );
    if (hit.kind === 'mismatch') {
      return errorResponse('conflict', ctx.requestId, {
        message: 'Idempotency-Key was already used for a different request.',
      });
    }
    if (hit.kind === 'replay') {
      const existing = ctx.store.calendar.events.get(hit.resourceId);
      if (!existing || existing.orgId !== auth.caller.orgId) {
        return errorResponse('not_found', ctx.requestId);
      }
      return jsonResponse(
        ctx.store.calendar.toEventResponse(
          ctx.store,
          existing,
          ctx.store.calendar.resolveProjectionTimeZone(ctx.store, auth.caller.orgId, auth.caller.userId)
        ),
        201,
        ctx.requestId
      );
    }
  }

  const refErr = checkEventReferences(ctx, auth.caller, validated);
  if (refErr) return refErr;

  if (roomClashes(ctx, auth.caller.orgId, v.roomId, spans, () => false)) {
    return errorResponse('room_booking_conflict', ctx.requestId);
  }

  const now = ctx.store.nowIso();
  const attendees: EventAttendeeRecord[] = [{ userId: auth.caller.userId, rsvp: 'accepted' }];
  for (const uid of v.attendeeIds) {
    if (uid !== auth.caller.userId) {
      attendees.push({ userId: uid, rsvp: 'needs_action' });
    }
  }

  const record: CalendarEventRecord = {
    id: newCalendarId(),
    orgId: auth.caller.orgId,
    organizerId: auth.caller.userId,
    layer: v.layer,
    teamId: v.teamId,
    kind: v.kind,
    showAs: v.showAs,
    visibility: v.visibility,
    title: v.title,
    description: v.description,
    location: v.location,
    color: v.color,
    roomId: v.roomId,
    conference: v.conference,
    agendaDocId: v.agendaDocId,
    isAllDay: v.isAllDay,
    startLocal: v.startLocal,
    timeZone: v.timeZone,
    durationMinutes: v.durationMinutes,
    startAt: v.startAt,
    endAt: v.endAt,
    startAtMs: v.startAtMs,
    endAtMs: v.endAtMs,
    startOn: v.startOn,
    endOn: v.endOn,
    attendees,
    cancelledAt: null,
    cancelledBy: null,
    rrule: ruleText,
    seriesId: null,
    recurrenceInstanceStart: null,
    reminderMinutes: v.reminderMinutes,
    slotSeq: newCalendarId(),
    createdAt: now,
    updatedAt: now,
  };

  ctx.store.calendar.events.set(record.id, record);
  if (idempotencyKey.status === 'valid' && canonicalBody !== null) {
    ctx.store.idempotency.record(
      auth.caller.orgId, auth.caller.userId, 'calendar_event_create', idempotencyKey.key,
      canonicalBody, record.id, ctx.store.nowMs()
    );
  }
  ctx.store.audit(auth.caller.orgId, 'calendar.event_created', 'calendar_event', record.id);
  return jsonResponse(
    ctx.store.calendar.toEventResponse(
      ctx.store,
      record,
      ctx.store.calendar.resolveProjectionTimeZone(ctx.store, auth.caller.orgId, auth.caller.userId)
    ),
    201,
    ctx.requestId
  );
}

export function handleGetEvent(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;

  const idRes = parseCalendarPathUuid('eventId', ctx.params.eventId);
  if (!idRes.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] });
  }

  const event = ctx.store.calendar.events.get(idRes.id);
  if (!event || !hasEventAccess(ctx, auth.caller, event)) {
    return errorResponse('not_found', ctx.requestId);
  }

  return jsonResponse(
    ctx.store.calendar.toEventResponse(
      ctx.store,
      event,
      ctx.store.calendar.resolveProjectionTimeZone(ctx.store, auth.caller.orgId, auth.caller.userId)
    ),
    200,
    ctx.requestId
  );
}

const PATCH_STRING_FIELDS = ['title', 'layer', 'teamId', 'kind', 'showAs', 'visibility', 'description', 'location', 'color', 'roomId', 'agendaDocId', 'startLocal', 'timeZone', 'startOn', 'endOn', 'rrule', 'editScope', 'instanceStart'];
const PATCH_INT_FIELDS = ['durationMinutes', 'reminderMinutes'];

/** The first field a strict PATCH deserialization would refuse, or null when the body reads cleanly. */
function unreadablePatchField(obj: Record<string, unknown>): string | null {
  for (const key of Object.keys(obj)) {
    if (!EVENT_BODY_KEYS.has(key) && key !== 'editScope' && key !== 'instanceStart') return `/${key}`;
  }
  for (const field of PATCH_STRING_FIELDS) {
    if (field in obj && obj[field] !== null && typeof obj[field] !== 'string') return `/${field}`;
  }
  if ('isAllDay' in obj && obj.isAllDay !== null && typeof obj.isAllDay !== 'boolean') return '/isAllDay';
  for (const field of PATCH_INT_FIELDS) {
    if (field in obj && obj[field] !== null && !(typeof obj[field] === 'number' && Number.isInteger(obj[field]))) return `/${field}`;
  }
  if ('attendeeIds' in obj && obj.attendeeIds !== null && (!Array.isArray(obj.attendeeIds) || obj.attendeeIds.some((id) => typeof id !== 'string'))) {
    return '/attendeeIds';
  }
  return null;
}

export async function handlePatchEvent(ctx: RequestContext): Promise<Response> {
  const before = snapshotFamilyForEvent(ctx.store, ctx.params.eventId ?? '');
  const res = await patchEvent(ctx);
  if (before && res.status === 200) {
    applyFamilyDiff(ctx.store, before, snapshotFamily(ctx.store, before.masterId));
  }
  return res;
}

async function patchEvent(ctx: RequestContext): Promise<Response> {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;

  let preloadedObj: Record<string, unknown> | null = null;
  if (auth.caller.role === 'guest') {
    const rejected = rejectCalendarBody(ctx.init, ctx.requestId, MAX_EVENTS_BODY_BYTES);
    if (rejected) return rejected;
    preloadedObj = await readJsonObject(ctx.init.body);
    if (!preloadedObj) {
      return errorResponse('invalid_request', ctx.requestId, { message: 'Request body must be a JSON object.' });
    }
    // An unreadable id or body answers the raw guest guard first, as the server pins: a body
    // that cannot be deserialized never reaches lookup or scope checks. A readable id and
    // body are judged later: after lookup, organizer, cancellation and scope checks, right
    // before validation on each path (see below and handleSeriesPatch).
    const unreadableField = unreadablePatchField(preloadedObj);
    if (parseUuid(ctx.params.eventId ?? '') === null || unreadableField !== null) {
      const rawErr = guestRawBodyRefusal(ctx, auth.caller, preloadedObj);
      if (rawErr) return rawErr;
      if (unreadableField !== null && parseUuid(ctx.params.eventId ?? '') !== null) {
        return errorResponse('invalid_request', ctx.requestId, { errors: [fieldError(unreadableField, 'invalid', 'Request body is invalid.')] });
      }
    }
  }

  const idRes = parseCalendarPathUuid('eventId', ctx.params.eventId);
  if (!idRes.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] });
  }

  let obj = preloadedObj;
  if (!obj) {
    const rejected = rejectCalendarBody(ctx.init, ctx.requestId, MAX_EVENTS_BODY_BYTES);
    if (rejected) return rejected;
    obj = await readJsonObject(ctx.init.body);
    if (!obj) {
      return errorResponse('invalid_request', ctx.requestId, { message: 'Request body must be a JSON object.' });
    }
  }

  const event = ctx.store.calendar.events.get(idRes.id);
  if (!event || event.orgId !== auth.caller.orgId) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (event.organizerId !== auth.caller.userId) {
    if (!hasEventAccess(ctx, auth.caller, event)) {
      return errorResponse('not_found', ctx.requestId);
    }
    return errorResponse('permission_denied', ctx.requestId, { message: 'Only the organizer can edit this event.' });
  }
  if (event.cancelledAt !== null) {
    return errorResponse('conflict', ctx.requestId, { message: 'Cancelled events cannot be edited.' });
  }
  // An exception of a cancelled master is cancelled with it, as the server refuses (edit.rs).
  const master = event.seriesId !== null ? ctx.store.calendar.events.get(event.seriesId) : undefined;
  if (master?.cancelledAt) {
    return errorResponse('conflict', ctx.requestId, { message: 'Cancelled events cannot be edited.' });
  }
  if (hasRule(event) || isExceptionRecord(event) || 'editScope' in obj || 'instanceStart' in obj || 'rrule' in obj) {
    return handleSeriesPatch(ctx, auth.caller as Caller, event, obj);
  }
  const baselineErr = guestRoomBaselineRefusal(ctx, auth.caller, event, obj);
  if (baselineErr) return baselineErr;
  if ('conference' in obj) {
    const forged = forgedConferenceError(obj.conference, event.conference);
    if (forged) return errorResponse('invalid_request', ctx.requestId, { errors: [forged] });
  }

  const unknownErrs = collectEventUnknownFields(obj);
  const validated = validateEventInput(patchInput(event, obj), unknownErrs);

  if (!validated.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: validated.errors });
  }

  const deniedErr = guestDeniedRefusal(ctx, auth.caller, event, validated.value);
  if (deniedErr) return deniedErr;
  const refErr = checkEventReferences(ctx, auth.caller, validated);
  if (refErr) return refErr;

  const v = validated.value;
  const refused = patchRoomBookingRefusal(ctx, auth.caller, event, v, singleSpan(v), (h) => h.familyId === event.id); if (refused) return refused;

  const nextAttendeeSet = new Set([event.organizerId, ...v.attendeeIds]);
  const prevAttendeeSet = new Set(event.attendees.map((a) => a.userId));
  const attendeesUnchanged =
    nextAttendeeSet.size === prevAttendeeSet.size && [...nextAttendeeSet].every((id) => prevAttendeeSet.has(id));

  const unchanged =
    attendeesUnchanged &&
    v.title === event.title &&
    v.layer === event.layer &&
    v.teamId === event.teamId &&
    v.kind === event.kind &&
    v.showAs === event.showAs &&
    v.visibility === event.visibility &&
    v.description === event.description &&
    v.location === event.location &&
    v.color === event.color &&
    v.roomId === event.roomId &&
    v.agendaDocId === event.agendaDocId &&
    v.isAllDay === event.isAllDay &&
    v.startLocal === event.startLocal &&
    v.timeZone === event.timeZone &&
    v.durationMinutes === event.durationMinutes &&
    v.startOn === event.startOn &&
    v.endOn === event.endOn &&
    sameConference(v.conference, event.conference) &&
    v.reminderMinutes === event.reminderMinutes;

  const tz = ctx.store.calendar.resolveProjectionTimeZone(ctx.store, auth.caller.orgId, auth.caller.userId);
  if (unchanged) {
    return jsonResponse(ctx.store.calendar.toEventResponse(ctx.store, event, tz), 200, ctx.requestId);
  }

  applyValidated(event, v, ctx.store.nowIso());
  ctx.store.audit(auth.caller.orgId, 'calendar.event_updated', 'calendar_event', event.id);
  return jsonResponse(ctx.store.calendar.toEventResponse(ctx.store, event, tz), 200, ctx.requestId);
}

export function handleDeleteEvent(ctx: RequestContext): Response {
  const before = snapshotFamilyForEvent(ctx.store, ctx.params.eventId ?? '');
  const res = deleteEvent(ctx);
  if (before && res.status === 204) {
    applyFamilyDiff(ctx.store, before, snapshotFamily(ctx.store, before.masterId));
  }
  return res;
}

function deleteEvent(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;

  const idRes = parseCalendarPathUuid('eventId', ctx.params.eventId);
  if (!idRes.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] });
  }

  const event = ctx.store.calendar.events.get(idRes.id);
  if (!event || event.orgId !== auth.caller.orgId) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (event.organizerId !== auth.caller.userId) {
    if (!hasEventAccess(ctx, auth.caller, event)) {
      return errorResponse('not_found', ctx.requestId);
    }
    return errorResponse('permission_denied', ctx.requestId, { message: 'Only the organizer can cancel this event.' });
  }

  const query = parseRawQuery(ctx.rawQuery);
  const hasScope = query.values.has('editScope') || query.values.has('instanceStart');
  if (hasRule(event) || hasScope) {
    return handleSeriesDelete(ctx, auth.caller as Caller, event, ctx.rawQuery);
  }

  if (event.cancelledAt !== null) {
    return noContentResponse(ctx.requestId);
  }

  const now = ctx.store.nowIso();
  event.cancelledAt = now;
  event.cancelledBy = auth.caller.userId;
  event.updatedAt = now;
  ctx.store.audit(auth.caller.orgId, 'calendar.event_cancelled', 'calendar_event', event.id);
  return noContentResponse(ctx.requestId);
}
