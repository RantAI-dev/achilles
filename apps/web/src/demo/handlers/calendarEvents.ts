import {
  type CalendarEventRecord,
  type EventAttendeeRecord,
  isActiveOrgMember,
  isUserInTeam,
  newCalendarId,
  parseCalendarPathUuid,
  requireCalendarCaller,
} from '../calendarStore';
import {
  intervalsOverlap,
  MAX_WINDOW_MS,
  parseRfc3339Instant,
} from '../calendarTime';
import {
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  noContentResponse,
  parsePageQuery,
  parseRawQuery,
  parseUuid,
  readJsonObject,
} from '../http';
import type { RequestContext } from './auth';
import {
  collectEventUnknownFields,
  MAX_EVENTS_BODY_BYTES,
  rejectCalendarBody,
  validateEventInput,
} from './calendarEventsValidate';

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

function encodeEventCursor(sortAt: string, id: string): string {
  const raw = `${sortAt}|${id}`;
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeEventCursor(raw: string): { sortAt: string; id: string } | null {
  try {
    const pad = raw.length % 4 === 0 ? '' : '='.repeat(4 - (raw.length % 4));
    const decoded = atob(raw.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const sep = decoded.indexOf('|');
    if (sep === -1) return null;
    const sortAt = decoded.slice(0, sep);
    const idRaw = decoded.slice(sep + 1);
    if (parseRfc3339Instant(sortAt) === null) return null;
    const id = parseUuid(idRaw);
    if (!id) return null;
    return { sortAt, id };
  } catch {
    return null;
  }
}

/** Rust `sort_at` for an event: `startAt` for timed, `start_on` at 00:00Z for all-day. */
function eventSortAt(event: CalendarEventRecord, intervalStartAt: string): string {
  return event.isAllDay ? `${event.startOn}T00:00:00.000Z` : intervalStartAt;
}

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
    ctx.store.audit(caller.orgId, 'calendar.room_booking_blocked', 'room', ZERO_UUID);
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

export function handleListEvents(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;

  const query = parseRawQuery(ctx.rawQuery);
  const errors: FieldError[] = [];

  let fromAtMs: number | null = null;
  if (query.invalidKeys.has('fromAt') || !query.values.has('fromAt')) {
    errors.push(fieldError('fromAt', query.values.has('fromAt') ? 'invalid' : 'required', 'fromAt is required.'));
  } else {
    fromAtMs = parseRfc3339Instant(query.values.get('fromAt') ?? '');
    if (fromAtMs === null) errors.push(fieldError('fromAt', 'invalid', 'Use an RFC 3339 instant.'));
  }

  let toAtMs: number | null = null;
  if (query.invalidKeys.has('toAt') || !query.values.has('toAt')) {
    errors.push(fieldError('toAt', query.values.has('toAt') ? 'invalid' : 'required', 'toAt is required.'));
  } else {
    toAtMs = parseRfc3339Instant(query.values.get('toAt') ?? '');
    if (toAtMs === null) errors.push(fieldError('toAt', 'invalid', 'Use an RFC 3339 instant.'));
  }

  if (fromAtMs !== null && toAtMs !== null && (toAtMs <= fromAtMs || toAtMs - fromAtMs > MAX_WINDOW_MS)) {
    errors.push(fieldError('toAt', 'invalid', 'toAt must be after fromAt and within 93 days.'));
  }

  const queryWithoutCursor = { values: new Map(query.values), invalidKeys: new Set(query.invalidKeys) };
  queryWithoutCursor.values.delete('cursor');
  queryWithoutCursor.invalidKeys.delete('cursor');
  const pageRes = parsePageQuery(queryWithoutCursor, { strictDecodeKeys: ['limit'] });
  if (!pageRes.ok) errors.push(...pageRes.errors);

  let after: { sortAt: string; id: string } | null = null;
  if (query.invalidKeys.has('cursor')) {
    errors.push(fieldError('cursor', 'invalid', 'Use the nextCursor of a previous page.'));
  } else if (query.values.has('cursor')) {
    const decoded = decodeEventCursor(query.values.get('cursor') ?? '');
    if (!decoded) errors.push(fieldError('cursor', 'invalid', 'Use the nextCursor of a previous page.'));
    else after = decoded;
  }

  if (errors.length > 0 || !pageRes.ok || fromAtMs === null || toAtMs === null) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const callerTz = ctx.store.calendar.resolveProjectionTimeZone(ctx.store, auth.caller.orgId, auth.caller.userId);
  const matching: { event: CalendarEventRecord; sortAt: string }[] = [];
  for (const ev of ctx.store.calendar.events.values()) {
    if (ev.orgId !== auth.caller.orgId || ev.cancelledAt !== null) continue;
    const isOwnOrInvited =
      ev.organizerId === auth.caller.userId || ev.attendees.some((a) => a.userId === auth.caller.userId);
    const isVisibleTeam =
      auth.caller.role !== 'guest' &&
      ev.layer === 'team' &&
      ev.visibility === 'default' &&
      ev.teamId !== null &&
      isUserInTeam(ctx.store, auth.caller.orgId, ev.teamId, auth.caller.userId);
    if (!isOwnOrInvited && !isVisibleTeam) continue;
    const interval = ctx.store.calendar.resolveEventInterval(ev, callerTz);
    if (!intervalsOverlap(interval.startAtMs, interval.endAtMs, fromAtMs, toAtMs)) continue;
    matching.push({ event: ev, sortAt: eventSortAt(ev, interval.startAt) });
  }

  matching.sort((a, b) =>
    a.sortAt !== b.sortAt
      ? a.sortAt < b.sortAt
        ? -1
        : 1
      : a.event.id < b.event.id
        ? -1
        : a.event.id > b.event.id
          ? 1
          : 0
  );

  const filtered = after
    ? matching.filter((m) => m.sortAt > after!.sortAt || (m.sortAt === after!.sortAt && m.event.id > after!.id))
    : matching;
  const limit = pageRes.page.limit;
  const hasMore = filtered.length > limit;
  const pageItems = hasMore ? filtered.slice(0, limit) : filtered;
  const data = pageItems.map((m) => ctx.store.calendar.toEventResponse(ctx.store, m.event, callerTz));
  const nextCursor =
    hasMore && pageItems.length > 0
      ? encodeEventCursor(pageItems[pageItems.length - 1].sortAt, pageItems[pageItems.length - 1].event.id)
      : null;

  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}

function checkEventReferences(
  ctx: RequestContext,
  caller: { userId: string; orgId: string; role: string },
  validated: ReturnType<typeof validateEventInput> & { ok: true }
): Response | null {
  const v = validated.value;
  if (v.layer === 'team' && v.teamId) {
    const team = ctx.store.teams.get(v.teamId);
    const inTeam = team && team.orgId === caller.orgId && isUserInTeam(ctx.store, caller.orgId, v.teamId, caller.userId);
    if (caller.role !== 'owner' && caller.role !== 'admin') {
      if (!inTeam) {
        return errorResponse('permission_denied', ctx.requestId, { message: 'You are not a member of that team.' });
      }
    } else if (!team || team.orgId !== caller.orgId) {
      return errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('/teamId', 'invalid', 'Team not found in this organization.')],
      });
    }
  }

  const refErrors: FieldError[] = [];
  for (let i = 0; i < v.attendeeIds.length; i += 1) {
    if (!isActiveOrgMember(ctx.store, caller.orgId, v.attendeeIds[i])) {
      refErrors.push(fieldError(`/attendeeIds/${i}`, 'invalid', 'Attendee must be an active member of the organization.'));
    }
  }

  let room: ReturnType<typeof ctx.store.calendar.rooms.get> | undefined;
  if (v.roomId) {
    room = ctx.store.calendar.rooms.get(v.roomId);
    if (!room || room.orgId !== caller.orgId) {
      refErrors.push(fieldError('/roomId', 'invalid', 'Meeting room not found in this organization.'));
    }
  }

  if (refErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: refErrors });
  }

  if (room && room.archivedAt !== null) {
    return errorResponse('conflict', ctx.requestId, { message: 'Meeting room is archived.' });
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

  if (!validated.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: validated.errors });
  }

  const refErr = checkEventReferences(ctx, auth.caller, validated);
  if (refErr) return refErr;

  const v = validated.value;
  if (v.roomId && v.startAtMs !== null && v.endAtMs !== null) {
    const conflicts = ctx.store.calendar.findRoomConflicts(auth.caller.orgId, v.roomId, v.startAtMs, v.endAtMs);
    if (conflicts.length > 0) {
      ctx.store.audit(auth.caller.orgId, 'calendar.room_booking_conflict', 'room', v.roomId);
      return errorResponse('room_booking_conflict', ctx.requestId);
    }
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
    createdAt: now,
    updatedAt: now,
  };

  ctx.store.calendar.events.set(record.id, record);
  ctx.store.calendar.setRoomBooking(record);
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

export async function handlePatchEvent(ctx: RequestContext): Promise<Response> {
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
    const guestErr = checkGuestEventGuard(ctx, auth.caller, preloadedObj);
    if (guestErr) return guestErr;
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

  const nextLayerRaw = 'layer' in obj ? obj.layer : event.layer;
  const leavingTeam = event.layer === 'team' && nextLayerRaw !== 'team';
  const nextKindRaw = 'kind' in obj ? obj.kind : event.kind;
  let mergedShowAs = 'showAs' in obj ? obj.showAs : event.showAs;
  if (!('showAs' in obj) && nextKindRaw !== event.kind) {
    mergedShowAs = nextKindRaw === 'ooo' ? 'ooo' : 'busy';
  }

  const mergedIsAllDay = 'isAllDay' in obj ? obj.isAllDay : event.isAllDay;
  const existingAttendees = event.attendees.filter((a) => a.userId !== event.organizerId).map((a) => a.userId);

  const unknownErrs = collectEventUnknownFields(obj);
  const validated = validateEventInput(
    {
      title: 'title' in obj ? obj.title : event.title,
      layer: nextLayerRaw,
      teamId: 'teamId' in obj ? obj.teamId : leavingTeam ? null : event.teamId,
      kind: nextKindRaw,
      showAs: mergedShowAs,
      visibility: 'visibility' in obj ? obj.visibility : event.visibility,
      description: 'description' in obj ? obj.description : event.description,
      location: 'location' in obj ? obj.location : event.location,
      color: 'color' in obj ? obj.color : event.color,
      roomId: 'roomId' in obj ? obj.roomId : event.roomId,
      conference: 'conference' in obj ? obj.conference : event.conference,
      agendaDocId: 'agendaDocId' in obj ? obj.agendaDocId : event.agendaDocId,
      attendeeIds: 'attendeeIds' in obj ? obj.attendeeIds : existingAttendees,
      isAllDay: mergedIsAllDay,
      startLocal: 'startLocal' in obj ? obj.startLocal : mergedIsAllDay ? null : event.startLocal,
      timeZone: 'timeZone' in obj ? obj.timeZone : mergedIsAllDay ? null : event.timeZone,
      durationMinutes: 'durationMinutes' in obj ? obj.durationMinutes : mergedIsAllDay ? null : event.durationMinutes,
      startOn: 'startOn' in obj ? obj.startOn : mergedIsAllDay ? event.startOn : null,
      endOn: 'endOn' in obj ? obj.endOn : mergedIsAllDay ? event.endOn : null,
    },
    unknownErrs
  );

  if (!validated.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: validated.errors });
  }

  const refErr = checkEventReferences(ctx, auth.caller, validated);
  if (refErr) return refErr;

  const v = validated.value;
  if (v.roomId && v.startAtMs !== null && v.endAtMs !== null) {
    const conflicts = ctx.store.calendar.findRoomConflicts(
      auth.caller.orgId,
      v.roomId,
      v.startAtMs,
      v.endAtMs,
      event.id
    );
    if (conflicts.length > 0) {
      ctx.store.audit(auth.caller.orgId, 'calendar.room_booking_conflict', 'room', v.roomId);
      return errorResponse('room_booking_conflict', ctx.requestId);
    }
  }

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
    JSON.stringify(v.conference) === JSON.stringify(event.conference);

  if (unchanged) {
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

  const existingByUser = new Map(event.attendees.map((a) => [a.userId, a.rsvp]));
  const nextAttendees: EventAttendeeRecord[] = [{ userId: event.organizerId, rsvp: 'accepted' }];
  for (const uid of v.attendeeIds) {
    if (uid !== event.organizerId) {
      nextAttendees.push({ userId: uid, rsvp: existingByUser.get(uid) ?? 'needs_action' });
    }
  }

  event.title = v.title;
  event.layer = v.layer;
  event.teamId = v.teamId;
  event.kind = v.kind;
  event.showAs = v.showAs;
  event.visibility = v.visibility;
  event.description = v.description;
  event.location = v.location;
  event.color = v.color;
  event.roomId = v.roomId;
  event.conference = v.conference;
  event.agendaDocId = v.agendaDocId;
  event.isAllDay = v.isAllDay;
  event.startLocal = v.startLocal;
  event.timeZone = v.timeZone;
  event.durationMinutes = v.durationMinutes;
  event.startAt = v.startAt;
  event.endAt = v.endAt;
  event.startAtMs = v.startAtMs;
  event.endAtMs = v.endAtMs;
  event.startOn = v.startOn;
  event.endOn = v.endOn;
  event.attendees = nextAttendees;
  event.updatedAt = ctx.store.nowIso();

  ctx.store.calendar.setRoomBooking(event);
  ctx.store.audit(auth.caller.orgId, 'calendar.event_updated', 'calendar_event', event.id);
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

export function handleDeleteEvent(ctx: RequestContext): Response {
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

  if (event.cancelledAt !== null) {
    return noContentResponse(ctx.requestId);
  }

  const now = ctx.store.nowIso();
  event.cancelledAt = now;
  event.updatedAt = now;
  ctx.store.calendar.roomBookings.delete(event.id);
  ctx.store.audit(auth.caller.orgId, 'calendar.event_cancelled', 'calendar_event', event.id);
  return noContentResponse(ctx.requestId);
}
