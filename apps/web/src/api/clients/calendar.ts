import type { Transport } from '../http';
import type { components } from '../schema.gen';
import { fetchAllPages, type PageResponse } from './pages';

type S = components['schemas'];

export type CalendarSettingsResponse = S['CalendarSettingsResponse'];
export type PatchCalendarSettingsRequest = S['PatchCalendarSettingsRequest'];
export type HolidayResponse = S['HolidayResponse'];
export type CreateHolidayRequest = S['CreateHolidayRequest'];
export type PatchHolidayRequest = S['PatchHolidayRequest'];
export type RoomResponse = S['RoomResponse'];
export type CreateRoomRequest = S['CreateRoomRequest'];
export type PatchRoomRequest = S['PatchRoomRequest'];
export type EventResponse = S['EventResponse'];
export type EventAttendeeResponse = S['EventAttendeeResponse'];
export type CreateEventRequest = S['CreateEventRequest'];
export type PatchEventRequest = S['PatchEventRequest'];
export type FreeBusyUserEntryResponse = S['FreeBusyUserEntryResponse'];
export type BusyRowResponse = S['BusyRowResponse'];
export type RoomTimelineEntryResponse = S['RoomTimelineEntryResponse'];
export type RoomAvailabilityRequestBody = S['RoomAvailabilityRequestBody'];
export type RoomAvailabilityResponse = S['RoomAvailabilityResponse'];
export type RoomConflictResponse = S['RoomConflictResponse'];
export type UserAvailabilityResponse = S['UserAvailabilityResponse'];
export type RsvpRequest = S['RsvpRequest'];
export type RsvpResponse = S['RsvpResponse'];
export type ProposeTimeRequest = S['ProposeTimeRequest'];

/** The answers a client may send; `needs_action` is only the stored default. */
export type RsvpAnswer = 'accepted' | 'tentative' | 'declined';

/** The server reads at most 93 days per window (docs/calendar-meetings.md "Calendar"). */
export const MAX_WINDOW_DAYS = 93;

const enc = encodeURIComponent;

function query(params: Record<string, string | number | boolean | null | undefined>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined) continue;
    parts.push(`${key}=${enc(String(value))}`);
  }
  return parts.join('&');
}

/** Walks every page of a list whose path already carries a query string. */
async function allPagesWithQuery<T>(t: Transport, pathWithQuery: string, signal?: AbortSignal): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | null = null;
  while (true) {
    const path: string = cursor === null ? `${pathWithQuery}&limit=200` : `${pathWithQuery}&limit=200&cursor=${enc(cursor)}`;
    const page: PageResponse<T> = await t.request<PageResponse<T>>({ method: 'GET', path, signal });
    all.push(...page.data);
    if (page.nextCursor === null || page.nextCursor === undefined) return all;
    cursor = page.nextCursor;
  }
}

// Settings

export function getCalendarSettings(t: Transport, signal?: AbortSignal): Promise<CalendarSettingsResponse> {
  return t.request<CalendarSettingsResponse>({ method: 'GET', path: '/v1/calendar/settings', signal });
}

export function patchCalendarSettings(t: Transport, body: PatchCalendarSettingsRequest): Promise<CalendarSettingsResponse> {
  return t.request<CalendarSettingsResponse>({ method: 'PATCH', path: '/v1/calendar/settings', body });
}

// Holidays

/** Every holiday, by date then id; `fromOn`/`toOn` are inclusive `YYYY-MM-DD`. */
export function listHolidays(
  t: Transport,
  range: { fromOn?: string; toOn?: string } = {},
  signal?: AbortSignal
): Promise<HolidayResponse[]> {
  return allPagesWithQuery<HolidayResponse>(t, `/v1/calendar/holidays?${query(range)}`, signal);
}

export function createHoliday(t: Transport, body: CreateHolidayRequest): Promise<HolidayResponse> {
  return t.request<HolidayResponse>({ method: 'POST', path: '/v1/calendar/holidays', body });
}

export function patchHoliday(t: Transport, holidayId: string, body: PatchHolidayRequest): Promise<HolidayResponse> {
  return t.request<HolidayResponse>({ method: 'PATCH', path: `/v1/calendar/holidays/${enc(holidayId)}`, body });
}

export function deleteHoliday(t: Transport, holidayId: string): Promise<void> {
  return t.request<void>({ method: 'DELETE', path: `/v1/calendar/holidays/${enc(holidayId)}` });
}

// Rooms

export function listRooms(t: Transport, opts: { includeArchived?: boolean } = {}, signal?: AbortSignal): Promise<RoomResponse[]> {
  if (opts.includeArchived) return allPagesWithQuery<RoomResponse>(t, '/v1/calendar/rooms?includeArchived=true', signal);
  return fetchAllPages<RoomResponse>(t, '/v1/calendar/rooms', 200, signal);
}

export function getRoom(t: Transport, roomId: string, signal?: AbortSignal): Promise<RoomResponse> {
  return t.request<RoomResponse>({ method: 'GET', path: `/v1/calendar/rooms/${enc(roomId)}`, signal });
}

export function createRoom(t: Transport, body: CreateRoomRequest): Promise<RoomResponse> {
  return t.request<RoomResponse>({ method: 'POST', path: '/v1/calendar/rooms', body });
}

export function patchRoom(t: Transport, roomId: string, body: PatchRoomRequest): Promise<RoomResponse> {
  return t.request<RoomResponse>({ method: 'PATCH', path: `/v1/calendar/rooms/${enc(roomId)}`, body });
}

export function archiveRoom(t: Transport, roomId: string): Promise<RoomResponse> {
  return t.request<RoomResponse>({ method: 'POST', path: `/v1/calendar/rooms/${enc(roomId)}/archive` });
}

export function unarchiveRoom(t: Transport, roomId: string): Promise<RoomResponse> {
  return t.request<RoomResponse>({ method: 'POST', path: `/v1/calendar/rooms/${enc(roomId)}/unarchive` });
}

/** Bookings of every room (or one) in `[fromAt, toAt)`; title and eventId are null without full access. */
export function listRoomTimeline(
  t: Transport,
  window: { fromAt: string; toAt: string; roomId?: string },
  signal?: AbortSignal
): Promise<RoomTimelineEntryResponse[]> {
  return allPagesWithQuery<RoomTimelineEntryResponse>(t, `/v1/calendar/rooms/timeline?${query(window)}`, signal);
}

/** Booked slots that overlap the proposed one; call it before save and again after a 409. */
export function roomAvailability(t: Transport, body: RoomAvailabilityRequestBody): Promise<RoomAvailabilityResponse> {
  return t.request<RoomAvailabilityResponse>({ method: 'POST', path: '/v1/calendar/rooms/availability', body });
}

// Events

/**
 * The caller's own and invited events that overlap `[fromAt, toAt)`, ordered by start.
 * With `includeCancelled`, cancelled events the caller organized or was invited to come along.
 */
export function listEvents(
  t: Transport,
  window: { fromAt: string; toAt: string; includeCancelled?: boolean },
  signal?: AbortSignal
): Promise<EventResponse[]> {
  const { includeCancelled, ...range } = window;
  return allPagesWithQuery<EventResponse>(
    t,
    `/v1/calendar/events?${query({ ...range, includeCancelled: includeCancelled || undefined })}`,
    signal
  );
}

export function getEvent(t: Transport, eventId: string, signal?: AbortSignal): Promise<EventResponse> {
  return t.request<EventResponse>({ method: 'GET', path: `/v1/calendar/events/${enc(eventId)}`, signal });
}

/** A room clash is `ApiError` 409 `room_booking_conflict`; an archived room is 409 `conflict`. */
export function createEvent(t: Transport, body: CreateEventRequest, idempotencyKey?: string): Promise<EventResponse> {
  const headers = idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined;
  return t.request<EventResponse>({ method: 'POST', path: '/v1/calendar/events', headers, body });
}

export function patchEvent(t: Transport, eventId: string, body: PatchEventRequest): Promise<EventResponse> {
  return t.request<EventResponse>({ method: 'PATCH', path: `/v1/calendar/events/${enc(eventId)}`, body });
}

/** Which occurrences a recurring cancel takes: `instanceStart` is left out for "all". */
export interface CancelScope {
  editScope: string;
  instanceStart?: string;
}

/** Cancels the event; a repeat is a quiet 204. A scope cancels part of a series (`editScope`, `instanceStart`). */
export function cancelEvent(t: Transport, eventId: string, scope?: CancelScope): Promise<void> {
  const q = scope ? query({ editScope: scope.editScope, instanceStart: scope.instanceStart }) : '';
  return t.request<void>({ method: 'DELETE', path: `/v1/calendar/events/${enc(eventId)}${q ? `?${q}` : ''}` });
}

// RSVP, propose time and the Achilles meeting (`calendar.rsvp`)

/**
 * Answers an invitation. The scope is the id plus `instanceStart`: a single event or an exception row
 * takes its own id and no `instanceStart`; a series master without `instanceStart` answers the whole
 * series, with it one occurrence. The organizer gets 409 `conflict`.
 */
export function rsvpEvent(t: Transport, eventId: string, body: { rsvp: RsvpAnswer; instanceStart?: string }): Promise<RsvpResponse> {
  return t.request<RsvpResponse>({ method: 'POST', path: `/v1/calendar/events/${enc(eventId)}/rsvp`, body });
}

/** Proposes a new time to the organizer, with the same scope rules as `rsvpEvent`; the answer stays. */
export function proposeEventTime(t: Transport, eventId: string, body: ProposeTimeRequest): Promise<RsvpResponse> {
  return t.request<RsvpResponse>({ method: 'POST', path: `/v1/calendar/events/${enc(eventId)}/propose-time`, body });
}

/**
 * Provisions an Achilles meeting for the event (organizer only, a single event or series master) and
 * returns the event with `conference: { provider: 'achilles', meetingId, joinUrl }`. A server without
 * a media plane answers `ApiError` 503 `unavailable`.
 */
export function addEventConference(t: Transport, eventId: string): Promise<EventResponse> {
  return t.request<EventResponse>({ method: 'POST', path: `/v1/calendar/events/${enc(eventId)}/conference` });
}

/** Turns the meeting on for one occurrence of a series. */
export function addEventOccurrenceConference(t: Transport, eventId: string, instanceStart: string): Promise<EventResponse> {
  return t.request<EventResponse>({
    method: 'POST',
    path: `/v1/calendar/events/${enc(eventId)}/conference/occurrence?instanceStart=${enc(instanceStart)}`,
  });
}

/** Hides a cancelled event from the caller's own calendar only; idempotent, 204. */
export function removeEventFromCalendar(t: Transport, eventId: string): Promise<void> {
  return t.request<void>({ method: 'POST', path: `/v1/calendar/events/${enc(eventId)}/remove-from-calendar` });
}

/** Removes the event's Achilles meeting and ends it; 204. */
export function removeEventConference(t: Transport, eventId: string): Promise<void> {
  return t.request<void>({ method: 'DELETE', path: `/v1/calendar/events/${enc(eventId)}/conference` });
}

// Free/busy and availability

/** One entry per requested user, in request order; `hidden` entries carry no rows. */
export async function freeBusy(
  t: Transport,
  body: { userIds: string[]; fromAt: string; toAt: string },
  signal?: AbortSignal
): Promise<FreeBusyUserEntryResponse[]> {
  const page = await t.request<PageResponse<FreeBusyUserEntryResponse>>({
    method: 'POST',
    path: '/v1/calendar/free-busy',
    body,
    signal,
  });
  return page.data;
}

export function userAvailability(t: Transport, userId: string, signal?: AbortSignal): Promise<UserAvailabilityResponse> {
  return t.request<UserAvailabilityResponse>({ method: 'GET', path: `/v1/calendar/availability/${enc(userId)}`, signal });
}
