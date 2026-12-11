// POST /v1/calendar/events/{eventId}/remove-from-calendar: hides a cancelled event from the
// caller's own calendar only (docs/calendar-meetings.md "Calendar"). Idempotent; a stranger gets
// 404 and a live event 409, exactly as the server's remove_from_calendar. An exception of a
// cancelled series stores the removal on the master, so every occurrence hides for that caller.
import { addCalendarRemoval } from '../calendarCancelledRows';
import { parseCalendarPathUuid, requireCalendarCaller } from '../calendarStore';
import { errorResponse, noContentResponse } from '../http';
import type { RequestContext } from './auth';

export function handleRemoveFromCalendar(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;

  const idRes = parseCalendarPathUuid('eventId', ctx.params.eventId);
  if (!idRes.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] });
  }

  const events = ctx.store.calendar.events;
  const event = events.get(idRes.id);
  if (!event || event.orgId !== auth.caller.orgId) {
    return errorResponse('not_found', ctx.requestId);
  }
  const master = event.seriesId !== null ? events.get(event.seriesId) : event;
  if (!master || master.orgId !== auth.caller.orgId) {
    return errorResponse('not_found', ctx.requestId);
  }

  const isOrganizer = auth.caller.userId === event.organizerId || auth.caller.userId === master.organizerId;
  const isAttendee =
    event.attendees.some((a) => a.userId === auth.caller.userId) || master.attendees.some((a) => a.userId === auth.caller.userId);
  if (!isOrganizer && !isAttendee) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (event.cancelledAt === null && master.cancelledAt === null) {
    return errorResponse('conflict', ctx.requestId, { message: 'Event is not cancelled.' });
  }

  const targetId = event.seriesId !== null && master.cancelledAt !== null ? master.id : event.id;
  addCalendarRemoval(ctx.store.calendar.eventRemovals, auth.caller.orgId, auth.caller.userId, targetId);
  return noContentResponse(ctx.requestId);
}
