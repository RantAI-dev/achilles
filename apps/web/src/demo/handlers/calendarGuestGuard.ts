// The guest PATCH rule (docs/calendar-meetings.md "Calendar"): a guest organizer keeps the
// room, layer, team and attendees already stored, repeating them or removing them is fine,
// and booking anew is refused. A new room, a new slot or the rooms layer is a room booking
// (one blocked audit, like create); a new team layer, team or attendee refuses quietly.
import { roomHolds, type RoomHold } from '../calendarHolds';
import type { CalendarEventRecord } from '../calendarStore';
import { errorResponse } from '../http';
import type { RequestContext } from './auth';
import type { ValidatedEventData } from './calendarEventsValidate';

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

interface GuestCaller {
  userId: string;
  orgId: string;
  role: string;
}

function slotKey(roomId: string, startAtMs: number, endAtMs: number): string {
  return `${roomId}|${startAtMs}|${endAtMs}`;
}

/** The `(room, start, end)` slots one family held before the edit, narrowed to the part the edit rebuilds. */
function heldSlots(
  ctx: RequestContext,
  orgId: string,
  base: CalendarEventRecord,
  familyId: string,
  keep: (hold: RoomHold) => boolean,
): Set<string> {
  const slots = new Set<string>();
  if (base.roomId === null) return slots;
  for (const hold of roomHolds(ctx.store.calendar.events.values(), orgId, base.roomId)) {
    if (hold.familyId === familyId && keep(hold)) slots.add(slotKey(hold.roomId, hold.startAtMs, hold.endAtMs));
  }
  return slots;
}

/**
 * The refusal a guest PATCH earns against `base`, or null when it may proceed. `spans` are the
 * bookings the edit rebuilds and `keep` narrows the family's held slots to the addressed part
 * (one occurrence, or the tail a split rebuilds); every other family slot stays untouched.
 */
export function guestPatchRefusal(
  ctx: RequestContext,
  caller: GuestCaller,
  base: CalendarEventRecord,
  v: ValidatedEventData,
  spans: { startAtMs: number; endAtMs: number }[],
  familyId: string,
  keep: (hold: RoomHold) => boolean = () => true,
): Response | null {
  if (caller.role !== 'guest') return null;
  const roomBlocked = (): Response => {
    ctx.store.audit(caller.orgId, 'calendar.room_booking_blocked', 'meeting_room', v.roomId ?? ZERO_UUID);
    return errorResponse('permission_denied', ctx.requestId);
  };
  if (v.layer === 'rooms' && base.layer !== 'rooms') return roomBlocked();
  if (v.roomId !== null && v.roomId !== base.roomId) return roomBlocked();
  if (v.roomId !== null) {
    const held = heldSlots(ctx, caller.orgId, base, familyId, keep);
    if (spans.some((s) => !held.has(slotKey(v.roomId!, s.startAtMs, s.endAtMs)))) return roomBlocked();
  }
  if (v.layer === 'team' && base.layer !== 'team') return errorResponse('permission_denied', ctx.requestId);
  if (v.teamId !== null && v.teamId !== base.teamId) return errorResponse('permission_denied', ctx.requestId);
  const previousAttendees = new Set(base.attendees.map((a) => a.userId));
  if (v.attendeeIds.some((id) => !previousAttendees.has(id))) return errorResponse('permission_denied', ctx.requestId);
  return null;
}
