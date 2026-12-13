// The guest PATCH rule (docs/calendar-meetings.md "Calendar"), as the server runs it: values
// that stay never refuse, whether omitted or repeated. Adding or changing the room, moving
// onto the rooms layer, or rebuilding a booking onto a slot the event or series did not hold
// is a room booking (one blocked audit); moving onto the team layer, adding or changing the
// team, widening a private team event to default visibility, or adding an attendee is refused
// quietly. An unchanged series rebuild names the rebooking instead of the plain refusal.
import { roomHolds } from '../calendarHolds';
import type { CalendarEventRecord } from '../calendarStore';
import { isExceptionRecord } from '../calendarSeriesRows';
import { errorResponse, parseUuid } from '../http';
import type { RequestContext } from './auth';
import { roomClashes } from './calendarEventsShared';
import { isAchillesConference, sameConference, type ValidatedEventData } from './calendarEventsValidate';

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const REBOOKED_MESSAGE = 'This change would book a room again for some occurrences. Edit single occurrences or remove the room.';
const GUEST_CANNOT_HOST_MESSAGE = 'Guests cannot host the new meeting this change would start. Change this event or all events instead.';

interface GuestCaller {
  userId: string;
  orgId: string;
  role: string;
}

function slotKey(roomId: string, startAtMs: number, endAtMs: number): string {
  return `${roomId}|${startAtMs}|${endAtMs}`;
}

function roomBlocked(ctx: RequestContext, caller: GuestCaller, roomId: string | null, message?: string): Response {
  const objectId = roomId !== null && parseUuid(roomId) !== null && roomId !== ZERO_UUID ? roomId : ZERO_UUID;
  ctx.store.audit(caller.orgId, 'calendar.room_booking_blocked', 'meeting_room', objectId, { operation: 'event_update' });
  return errorResponse('permission_denied', ctx.requestId, message === undefined ? undefined : { message });
}

/** The room a hold belongs to the family of `base`: its series master for an exception, else itself. */
function familyIdOf(base: CalendarEventRecord): string {
  return isExceptionRecord(base) ? base.seriesId : base.id;
}

/** Every `(room, start, end)` slot the event or series held before the edit, under any row. */
function heldSlots(ctx: RequestContext, orgId: string, base: CalendarEventRecord): Set<string> {
  const slots = new Set<string>();
  if (base.roomId === null) return slots;
  const familyId = familyIdOf(base);
  for (const hold of roomHolds(ctx.store.calendar.events.values(), orgId, base.roomId)) {
    if (hold.familyId === familyId) slots.add(slotKey(hold.roomId, hold.startAtMs, hold.endAtMs));
  }
  return slots;
}

/** The timing fields a rebuild can change: all-day, start, zone, duration and all-day dates. */
function timingChanged(base: CalendarEventRecord, v: ValidatedEventData): boolean {
  return base.isAllDay !== v.isAllDay
    || base.startLocal !== v.startLocal
    || base.timeZone !== v.timeZone
    || base.durationMinutes !== v.durationMinutes
    || base.startOn !== v.startOn
    || base.endOn !== v.endOn;
}

/**
 * Whether this rebuild itself books nothing new — no timing, rule or room change — so a new
 * slot can only be one the rebuild released. Only then does a slot refusal earn the
 * rebooking message; a moved series gets the plain refusal, as the server rules.
 */
export function isUnchangedRebuild(base: CalendarEventRecord, v: ValidatedEventData, ruleUnchanged: boolean): boolean {
  return ruleUnchanged && v.roomId === base.roomId && !timingChanged(base, v);
}

/**
 * The pre-validation room baseline for a guest PATCH: the raw body against the stored event.
 * For an unreadable id it runs first with no stored event; for a readable one it runs right
 * before validation, after lookup and scope checks (the caller places it). Only a new room
 * or a move onto the rooms layer is judged here; the slot, team, visibility and attendee
 * rules stay after validation, against the merged values.
 */
export function guestRoomBaselineRefusal(
  ctx: RequestContext,
  caller: GuestCaller,
  stored: CalendarEventRecord | null,
  body: Record<string, unknown>,
): Response | null {
  if (caller.role !== 'guest') return null;
  const hasRoom = 'roomId' in body && body.roomId !== null;
  const isRoomsLayer = body.layer === 'rooms';
  if (!hasRoom && !isRoomsLayer) return null;
  const bodyRoomId = typeof body.roomId === 'string' ? body.roomId : null;
  if (hasRoom && stored?.roomId !== body.roomId) return roomBlocked(ctx, caller, bodyRoomId);
  // The rooms-layer audit names the requested room, else the stored one, else no room.
  if (isRoomsLayer && stored?.layer !== 'rooms') return roomBlocked(ctx, caller, hasRoom ? bodyRoomId : (stored?.roomId ?? null));
  return null;
}

/**
 * The raw guest guard the server runs when the path id or the body cannot be read at all
 * (`guard_guest_event_json`): judged on the raw JSON alone, with no stored event to compare.
 * A room or the rooms layer is an audited booking; a team, a teamId or a non-self attendee
 * is refused quietly. Used for unreadable ids and unreadable bodies.
 */
export function guestRawBodyRefusal(
  ctx: RequestContext,
  caller: GuestCaller,
  body: Record<string, unknown>,
): Response | null {
  if (caller.role !== 'guest') return null;
  if (('roomId' in body && body.roomId !== null) || body.layer === 'rooms') {
    return roomBlocked(ctx, caller, typeof body.roomId === 'string' ? body.roomId : null);
  }
  if (body.layer === 'team' || ('teamId' in body && body.teamId !== null)) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (Array.isArray(body.attendeeIds) && body.attendeeIds.some((id) => id !== caller.userId)) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  return null;
}

/**
 * The room-booking part of the guest rule alone, for checks that must run before a new rule
 * is parsed: adding or changing the room, or moving onto the rooms layer.
 */
export function guestRoomOrLayerRefusal(
  ctx: RequestContext,
  caller: GuestCaller,
  base: CalendarEventRecord,
  v: ValidatedEventData,
): Response | null {
  if (caller.role !== 'guest') return null;
  if (v.layer === 'rooms' && base.layer !== 'rooms') return roomBlocked(ctx, caller, v.roomId);
  if (v.roomId !== null && v.roomId !== base.roomId) return roomBlocked(ctx, caller, v.roomId);
  return null;
}

/**
 * The unaudited guest refusals against the merged values (`check_guest_event_rules_for_edit`):
 * moving onto the team layer, changing the team, widening a private team event to default
 * visibility, or adding an attendee. Handlers run this before attendee and team existence
 * checks, as the server does, so an unknown added attendee is 403 rather than 400.
 */
export function guestDeniedRefusal(
  ctx: RequestContext,
  caller: GuestCaller,
  base: CalendarEventRecord,
  v: ValidatedEventData,
): Response | null {
  if (caller.role !== 'guest') return null;
  if (v.layer === 'team' && base.layer !== 'team') return errorResponse('permission_denied', ctx.requestId);
  if (v.teamId !== null && v.teamId !== base.teamId) return errorResponse('permission_denied', ctx.requestId);
  // Widening a private team event to default visibility is refused like adding a team; narrowing stays allowed.
  if (v.layer === 'team' && v.visibility === 'default' && base.visibility !== 'default') return errorResponse('permission_denied', ctx.requestId);
  const previousAttendees = new Set(base.attendees.map((a) => a.userId));
  if (v.attendeeIds.some((id) => !previousAttendees.has(id))) return errorResponse('permission_denied', ctx.requestId);
  return null;
}

/**
 * The refusal a guest PATCH earns against `base`, or null when it may proceed. `spans` are the
 * bookings the edit rebuilds; one on a slot the family did not hold is a new booking. Pass
 * `rebooked` only for an `all`/`following` rebuild that itself books nothing new (see
 * `isUnchangedRebuild`), which the server names instead of the plain refusal.
 */
export function guestPatchRefusal(
  ctx: RequestContext,
  caller: GuestCaller,
  base: CalendarEventRecord,
  v: ValidatedEventData,
  spans: { startAtMs: number; endAtMs: number }[],
  rebooked = false,
): Response | null {
  if (caller.role !== 'guest') return null;
  const roomErr = guestRoomOrLayerRefusal(ctx, caller, base, v);
  if (roomErr) return roomErr;
  const deniedErr = guestDeniedRefusal(ctx, caller, base, v);
  if (deniedErr) return deniedErr;
  if (v.roomId !== null) {
    const held = heldSlots(ctx, caller.orgId, base);
    if (spans.some((s) => !held.has(slotKey(v.roomId!, s.startAtMs, s.endAtMs)))) {
      return roomBlocked(ctx, caller, v.roomId, rebooked ? REBOOKED_MESSAGE : undefined);
    }
  }
  return null;
}

/**
 * The guest patch refusal, then the split-meeting refusal when `master` is given, else
 * the room clash over the same spans: a refusal another slot cannot fix comes before the
 * 409, and a wanted slot the family holds passes the guest check to clash here.
 */
export function patchRoomBookingRefusal(
  ctx: RequestContext,
  caller: GuestCaller,
  base: CalendarEventRecord,
  v: ValidatedEventData,
  spans: { startAtMs: number; endAtMs: number }[],
  ignore: Parameters<typeof roomClashes>[4],
  rebooked = false,
  master?: CalendarEventRecord,
): Response | null {
  const guestErr = guestPatchRefusal(ctx, caller, base, v, spans, rebooked);
  if (guestErr) return guestErr;
  if (master) {
    const splitErr = guestSplitMeetingRefusal(ctx, caller, master, v);
    if (splitErr) return splitErr;
  }
  if (roomClashes(ctx, caller.orgId, v.roomId, spans, ignore)) {
    return errorResponse('room_booking_conflict', ctx.requestId);
  }
  return null;
}

/**
 * The refusal for a guest `following` split that keeps the series Achilles link: the
 * split would start a new meeting after the commit and a guest cannot host it. Runs
 * after the guest room refusal and before the room clash, as the server does, and
 * writes no audit row.
 */
export function guestSplitMeetingRefusal(
  ctx: RequestContext,
  caller: GuestCaller,
  master: CalendarEventRecord,
  v: ValidatedEventData,
): Response | null {
  if (caller.role !== 'guest') return null;
  if (v.kind !== 'event') return null;
  if (!isAchillesConference(master.conference)) return null;
  if (!sameConference(v.conference, master.conference)) return null;
  return errorResponse('permission_denied', ctx.requestId, { message: GUEST_CANNOT_HOST_MESSAGE });
}
