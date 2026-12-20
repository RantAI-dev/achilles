import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { OrganizationCalendarSettings } from '../../types/achilles';
import { useAccess } from '../AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  addEventConference,
  addEventOccurrenceConference,
  archiveRoom,
  cancelEvent,
  proposeEventTime,
  removeEventConference,
  removeEventFromCalendar,
  rsvpEvent,
  type ProposeTimeRequest,
  type RsvpAnswer,
  createEvent,
  createHoliday,
  createRoom,
  deleteHoliday,
  freeBusy,
  getCalendarSettings,
  getEvent,
  listEvents,
  listHolidays,
  listRooms,
  listRoomTimeline,
  patchCalendarSettings,
  patchEvent,
  patchHoliday,
  patchRoom,
  roomAvailability,
  unarchiveRoom,
  userAvailability,
  type CalendarSettingsResponse,
  type CancelScope,
  type CreateEventRequest,
  type CreateHolidayRequest,
  type CreateRoomRequest,
  type EventResponse,
  type FreeBusyUserEntryResponse,
  type HolidayResponse,
  type PatchCalendarSettingsRequest,
  type PatchEventRequest,
  type PatchHolidayRequest,
  type PatchRoomRequest,
  type RoomAvailabilityRequestBody,
  type RoomResponse,
  type RoomTimelineEntryResponse,
  type UserAvailabilityResponse,
} from '../clients/calendar';
import { calKeys, useCalendarQueryClient } from './calendarKeys';
import { meetingKeys, useMeetingQueryClient } from './meetingKeys';

// Reads. `calendar` backs events, free/busy, the room timeline and availability; `calendar.settings`
// backs settings, holidays and rooms (apps/web/src/api/migratedModules.ts).

/** A half-open instant window `[fromAt, toAt)` in wire format; at most MAX_WINDOW_DAYS long. */
export interface CalendarWindow {
  fromAt: string;
  toAt: string;
}

export function useCalendarSettings(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('calendar.settings');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useCalendarQueryClient();
  return useQuery<CalendarSettingsResponse>(
    {
      queryKey: calKeys.settings(epoch),
      queryFn: ({ signal }) => getCalendarSettings(transport, signal),
      enabled: (options?.enabled ?? true) && canAccess('calendar.settings'),
    },
    queryClient
  );
}

export function useHolidays(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('calendar.settings');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useCalendarQueryClient();
  return useQuery<HolidayResponse[]>(
    {
      queryKey: calKeys.holidays(epoch),
      queryFn: ({ signal }) => listHolidays(transport, {}, signal),
      enabled: (options?.enabled ?? true) && canAccess('calendar.settings'),
    },
    queryClient
  );
}

/** Active rooms, or every room with `includeArchived`. Guests get 403 from both doors; pass `enabled: false`. */
export function useRooms(options?: { enabled?: boolean; includeArchived?: boolean }) {
  const transport = useFeatureTransport('calendar.settings');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useCalendarQueryClient();
  const includeArchived = options?.includeArchived ?? false;
  return useQuery<RoomResponse[]>(
    {
      queryKey: calKeys.rooms(epoch, includeArchived),
      queryFn: ({ signal }) => listRooms(transport, { includeArchived }, signal),
      enabled: (options?.enabled ?? true) && canAccess('calendar.settings'),
    },
    queryClient
  );
}

/**
 * The caller's own and invited events overlapping the window. `includeCancelled` rides in the
 * cache key, so a live-only consumer on the same window never gets the cancelled-inclusive list.
 */
export function useCalendarEvents(window: CalendarWindow, options?: { enabled?: boolean; includeCancelled?: boolean }) {
  const transport = useFeatureTransport('calendar');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useCalendarQueryClient();
  const includeCancelled = options?.includeCancelled ?? false;
  return useQuery<EventResponse[]>(
    {
      queryKey: calKeys.events(epoch, window.fromAt, window.toAt, includeCancelled),
      queryFn: ({ signal }) => listEvents(transport, { ...window, includeCancelled }, signal),
      enabled: (options?.enabled ?? true) && canAccess('calendar'),
    },
    queryClient
  );
}

/** One event by id, for a room booking the caller may open but is not invited to. */
export function useCalendarEvent(eventId: string | null, options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('calendar');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useCalendarQueryClient();
  return useQuery<EventResponse>(
    {
      queryKey: calKeys.event(epoch, eventId ?? ''),
      queryFn: ({ signal }) => getEvent(transport, eventId ?? '', signal),
      enabled: (options?.enabled ?? true) && eventId !== null && canAccess('calendar'),
    },
    queryClient
  );
}

/** Masked busy rows of other people; `hidden` entries mean the caller may not see them. */
export function useFreeBusy(userIds: readonly string[], window: CalendarWindow, options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('calendar');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useCalendarQueryClient();
  return useQuery<FreeBusyUserEntryResponse[]>(
    {
      queryKey: calKeys.freeBusy(epoch, userIds, window.fromAt, window.toAt),
      queryFn: ({ signal }) => freeBusy(transport, { userIds: [...userIds], ...window }, signal),
      enabled: (options?.enabled ?? true) && userIds.length > 0 && canAccess('calendar'),
    },
    queryClient
  );
}

/** Room bookings in the window; title and eventId are null where the caller lacks full access. */
export function useRoomTimeline(window: CalendarWindow, options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('calendar');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useCalendarQueryClient();
  return useQuery<RoomTimelineEntryResponse[]>(
    {
      queryKey: calKeys.timeline(epoch, window.fromAt, window.toAt),
      queryFn: ({ signal }) => listRoomTimeline(transport, window, signal),
      enabled: (options?.enabled ?? true) && canAccess('calendar'),
    },
    queryClient
  );
}

/** `available | in_meeting | busy | ooo | unknown` for the profile card. */
export function useUserAvailability(userId: string | null, options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('calendar');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useCalendarQueryClient();
  return useQuery<UserAvailabilityResponse>(
    {
      queryKey: calKeys.availability(epoch, userId ?? ''),
      queryFn: ({ signal }) => userAvailability(transport, userId ?? '', signal),
      enabled: (options?.enabled ?? true) && userId !== null && canAccess('calendar'),
    },
    queryClient
  );
}

const DEFAULT_SETTINGS: OrganizationCalendarSettings = {
  workingDays: [1, 2, 3, 4, 5],
  workStartHour: 9,
  workEndHour: 18,
  weekStartsOn: 1,
  holidays: [],
};

function hoursOf(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h + (m || 0) / 60;
}

/** Maps the server's settings and holidays to the shape Tasks, Base, Meetings and the sidebar draw. */
export function toOrgCalendarSettings(
  settings: CalendarSettingsResponse | undefined,
  holidays: readonly HolidayResponse[] | undefined
): OrganizationCalendarSettings {
  return {
    // The server counts ISO weekdays (1 = Monday .. 7 = Sunday); the views count JS ones (0 = Sunday).
    workingDays: settings ? settings.workingHours.days.map((d) => d % 7).sort((a, b) => a - b) : DEFAULT_SETTINGS.workingDays,
    workStartHour: settings ? hoursOf(settings.workingHours.start) : DEFAULT_SETTINGS.workStartHour,
    workEndHour: settings ? hoursOf(settings.workingHours.end) : DEFAULT_SETTINGS.workEndHour,
    weekStartsOn: settings ? (settings.weekStartsOn === 'sunday' ? 0 : 1) : DEFAULT_SETTINGS.weekStartsOn,
    holidays: (holidays ?? []).map((h) => ({ id: h.id, date: h.occursOn, name: h.name, kind: h.kind as 'public' | 'company' })),
  };
}

/** The org's working days, hours, week start and holidays; the server defaults until loaded. */
export function useOrgCalendarSettings(): OrganizationCalendarSettings {
  const settings = useCalendarSettings();
  const holidays = useHolidays();
  return useMemo(() => toOrgCalendarSettings(settings.data, holidays.data), [settings.data, holidays.data]);
}

// Writes. Event writes refresh every event, free/busy, timeline and availability query.

function useInvalidate(prefixes: ((epoch: number) => readonly unknown[])[]) {
  const queryClient = useCalendarQueryClient();
  const epoch = useSessionEpoch();
  return () => Promise.all(prefixes.map((p) => queryClient.invalidateQueries({ queryKey: p(epoch) })));
}

export const EVENT_READS = [calKeys.eventsAll, calKeys.freeBusyAll, calKeys.timelineAll, (e: number) => ['cal', e, 'availability'] as const];

/** A create may carry its idempotency key wrapped around the body, or stay a bare body. */
export type IdempotentCreate<T> = T | { body: T; idempotencyKey?: string };

export function isIdempotentCreate<T>(input: IdempotentCreate<T>): input is { body: T; idempotencyKey?: string } {
  if (typeof input !== 'object' || input === null || !('body' in input)) return false;
  const body = (input as { body: unknown }).body;
  return typeof body === 'object' && body !== null && !Array.isArray(body);
}

export function useCreateEvent() {
  const transport = useFeatureTransport('calendar');
  const invalidate = useInvalidate(EVENT_READS);
  return useMutation(
    {
      mutationFn: (input: IdempotentCreate<CreateEventRequest>) =>
        isIdempotentCreate(input)
          ? createEvent(transport, input.body, input.idempotencyKey)
          : createEvent(transport, input),
      onSuccess: () => invalidate(),
    },
    useCalendarQueryClient()
  );
}

// A moved or cancelled event changes a meeting's scheduleState, so its reads refresh too.
function useInvalidateEventsAndMeetings() {
  const invalidate = useInvalidate(EVENT_READS);
  const meetingClient = useMeetingQueryClient();
  const epoch = useSessionEpoch();
  return async () => {
    await invalidate();
    await meetingClient.invalidateQueries({ queryKey: meetingKeys.all(epoch) });
  };
}

export function usePatchEvent() {
  const transport = useFeatureTransport('calendar');
  const invalidate = useInvalidateEventsAndMeetings();
  return useMutation(
    {
      mutationFn: ({ id, body }: { id: string; body: PatchEventRequest }) => patchEvent(transport, id, body),
      onSuccess: () => invalidate(),
    },
    useCalendarQueryClient()
  );
}

// RSVP, propose time and the Achilles meeting (`calendar.rsvp`). Each one refreshes the same reads as a
// write to an event, because an answer changes the attendee list and a meeting changes `conference`.

export function useRsvpEvent() {
  const transport = useFeatureTransport('calendar.rsvp');
  const invalidate = useInvalidate(EVENT_READS);
  return useMutation(
    {
      mutationFn: ({ id, body }: { id: string; body: { rsvp: RsvpAnswer; instanceStart?: string } }) =>
        rsvpEvent(transport, id, body),
      onSuccess: () => invalidate(),
    },
    useCalendarQueryClient()
  );
}

export function useProposeEventTime() {
  const transport = useFeatureTransport('calendar.rsvp');
  const invalidate = useInvalidate(EVENT_READS);
  return useMutation(
    {
      mutationFn: ({ id, body }: { id: string; body: ProposeTimeRequest }) => proposeEventTime(transport, id, body),
      onSuccess: () => invalidate(),
    },
    useCalendarQueryClient()
  );
}

export function useAddEventConference() {
  const transport = useFeatureTransport('calendar.rsvp');
  const invalidate = useInvalidate(EVENT_READS);
  return useMutation(
    { mutationFn: (id: string) => addEventConference(transport, id), onSuccess: () => invalidate() },
    useCalendarQueryClient()
  );
}

/** A meeting for one occurrence of a series (`POST .../conference/occurrence`). */
export function useAddEventOccurrenceConference() {
  const transport = useFeatureTransport('calendar.rsvp');
  const invalidate = useInvalidate(EVENT_READS);
  return useMutation(
    {
      mutationFn: ({ id, instanceStart }: { id: string; instanceStart: string }) =>
        addEventOccurrenceConference(transport, id, instanceStart),
      onSuccess: () => invalidate(),
    },
    useCalendarQueryClient()
  );
}

export function useRemoveEventConference() {
  const transport = useFeatureTransport('calendar.rsvp');
  const invalidate = useInvalidate(EVENT_READS);
  return useMutation(
    { mutationFn: (id: string) => removeEventConference(transport, id), onSuccess: () => invalidate() },
    useCalendarQueryClient()
  );
}

/** Cancels one event; `scope` (for a recurring series) picks the occurrences, see `CancelScope`. */
export function useCancelEvent() {
  const transport = useFeatureTransport('calendar');
  const invalidate = useInvalidateEventsAndMeetings();
  return useMutation(
    {
      mutationFn: ({ id, scope }: { id: string; scope?: CancelScope }) => cancelEvent(transport, id, scope),
      onSuccess: () => invalidate(),
    },
    useCalendarQueryClient()
  );
}

/** Hides a cancelled event from the caller's own calendar; the event list refetches on success. */
export function useRemoveEventFromCalendar() {
  const transport = useFeatureTransport('calendar');
  const invalidate = useInvalidate(EVENT_READS);
  return useMutation(
    { mutationFn: (id: string) => removeEventFromCalendar(transport, id), onSuccess: () => invalidate() },
    useCalendarQueryClient()
  );
}

/** The `conference` object the calendar writes for an Achilles meeting; null means none. */
export interface AchillesConference {
  provider: 'achilles';
  meetingId: string;
}

/** Reads `EventResponse.conference` back as an Achilles meeting, or null for anything else. */
export function achillesConferenceOf(conference: unknown): AchillesConference | null {
  if (typeof conference !== 'object' || conference === null) return null;
  const c = conference as Record<string, unknown>;
  return c.provider === 'achilles' && typeof c.meetingId === 'string' ? { provider: 'achilles', meetingId: c.meetingId } : null;
}

/** Not cached: the form calls it on every slot change and again after a 409. */
export function useRoomAvailabilityCheck() {
  const transport = useFeatureTransport('calendar');
  return useMutation({ mutationFn: (body: RoomAvailabilityRequestBody) => roomAvailability(transport, body) }, useCalendarQueryClient());
}

export function usePatchCalendarSettings() {
  const transport = useFeatureTransport('calendar.settings');
  const invalidate = useInvalidate([calKeys.settings]);
  return useMutation(
    { mutationFn: (body: PatchCalendarSettingsRequest) => patchCalendarSettings(transport, body), onSuccess: () => invalidate() },
    useCalendarQueryClient()
  );
}

export function useCreateHoliday() {
  const transport = useFeatureTransport('calendar.settings');
  const invalidate = useInvalidate([calKeys.holidays]);
  return useMutation(
    { mutationFn: (body: CreateHolidayRequest) => createHoliday(transport, body), onSuccess: () => invalidate() },
    useCalendarQueryClient()
  );
}

export function usePatchHoliday() {
  const transport = useFeatureTransport('calendar.settings');
  const invalidate = useInvalidate([calKeys.holidays]);
  return useMutation(
    {
      mutationFn: ({ id, body }: { id: string; body: PatchHolidayRequest }) => patchHoliday(transport, id, body),
      onSuccess: () => invalidate(),
    },
    useCalendarQueryClient()
  );
}

export function useDeleteHoliday() {
  const transport = useFeatureTransport('calendar.settings');
  const invalidate = useInvalidate([calKeys.holidays]);
  return useMutation({ mutationFn: (id: string) => deleteHoliday(transport, id), onSuccess: () => invalidate() }, useCalendarQueryClient());
}

const ROOM_READS = [calKeys.roomsAll, calKeys.timelineAll];

export function useCreateRoom() {
  const transport = useFeatureTransport('calendar.settings');
  const invalidate = useInvalidate(ROOM_READS);
  return useMutation(
    { mutationFn: (body: CreateRoomRequest) => createRoom(transport, body), onSuccess: () => invalidate() },
    useCalendarQueryClient()
  );
}

export function usePatchRoom() {
  const transport = useFeatureTransport('calendar.settings');
  const invalidate = useInvalidate(ROOM_READS);
  return useMutation(
    {
      mutationFn: ({ id, body }: { id: string; body: PatchRoomRequest }) => patchRoom(transport, id, body),
      onSuccess: () => invalidate(),
    },
    useCalendarQueryClient()
  );
}

export function useArchiveRoom() {
  const transport = useFeatureTransport('calendar.settings');
  const invalidate = useInvalidate(ROOM_READS);
  return useMutation(
    {
      mutationFn: ({ id, archived }: { id: string; archived: boolean }) =>
        archived ? archiveRoom(transport, id) : unarchiveRoom(transport, id),
      onSuccess: () => invalidate(),
    },
    useCalendarQueryClient()
  );
}
