import { useEffect, useMemo, useState } from 'react';
import type {
  CreateEventRequest,
  PatchEventRequest,
  RoomAvailabilityRequestBody,
  RoomConflictResponse,
} from '../../api/clients/calendar';
import { isApiError } from '../../api/errors';
import { useFreeBusy, useRoomAvailabilityCheck } from '../../api/queries/useCalendar';
import { addDays } from '../../lib/schedule';
import { startOfDayInstant, toWireInstant, wallClockToInstant } from '../../lib/zonedTime';
import { useAchilles } from '../../store/AchillesContext';
import type { CalendarLayer } from '../../types/achilles';
import { LAYER_COLOR_MAP, formatInstantRange } from './calendarMappers';

export function buildEventRequestPayload(args: {
  title: string;
  /** Omitted from the body when undefined, so an unchanged field is not sent (a guest edit). */
  layer?: CalendarLayer;
  location: string;
  attendeeIds?: string[];
  teamId?: string | null;
  roomId?: string | null;
  /** Omitted from the body when undefined, so an unchanged field is not sent. */
  reminderMinutes?: number | null;
  isAllDay: boolean;
  eventDate: string;
  endDate: string;
  startLocal: string;
  ianaTimeZone: string;
  durationMinutes: number;
}): CreateEventRequest & PatchEventRequest {
  // The Achilles meeting is not part of the body: the server refuses a conference that names a meeting.
  const base = {
    title: args.title,
    ...(args.layer !== undefined ? { layer: args.layer, color: LAYER_COLOR_MAP[args.layer] } : {}),
    location: args.location.trim() || undefined,
    ...(args.attendeeIds !== undefined ? { attendeeIds: args.attendeeIds } : {}),
    ...(args.teamId !== undefined ? { teamId: args.teamId } : {}),
    ...(args.roomId !== undefined ? { roomId: args.roomId } : {}),
    ...(args.reminderMinutes !== undefined ? { reminderMinutes: args.reminderMinutes } : {}),
  };
  if (args.isAllDay) {
    return {
      ...base,
      isAllDay: true,
      startOn: args.eventDate,
      endOn: args.endDate >= args.eventDate ? args.endDate : args.eventDate,
    };
  }
  return {
    ...base,
    isAllDay: false,
    startLocal: args.startLocal,
    timeZone: args.ianaTimeZone,
    durationMinutes: args.durationMinutes,
  };
}

// An all-day event holds no room, so a guest edit that turns one all-day must release the
// stored room (and leave the rooms layer, which requires one); removing the room is allowed.
export function guestEditRoomRelease(
  editingEvent: { roomId: string | null; layer: CalendarLayer } | null,
  isAllDay: boolean,
): { roomId?: null; layer?: CalendarLayer } {
  if (!editingEvent?.roomId || !isAllDay) return {};
  return editingEvent.layer === 'rooms' ? { roomId: null, layer: 'personal' } : { roomId: null };
}

/** The series part of a room check: the rule being saved and which occurrences the edit replaces. */
export interface SeriesCheck {
  rrule: string | null;
  excludeEventId: string | null;
  editScope: string | null;
  instanceStart: string | null;
  /** The timed series start the save sends, when it differs from the form's occurrence start. */
  start?: { startLocal: string; timeZone: string; durationMinutes: number } | null;
}

interface UseEventFormChecksArgs {
  open: boolean;
  isGuest: boolean;
  isAllDay: boolean;
  roomId: string;
  eventDate: string;
  endDate: string;
  startLocal: string;
  durationMinutes: number;
  ianaTimeZone: string;
  editingEventId: string | null;
  attendeeIds: readonly string[];
  /** Null for a single event; a series check sends its rule and scope to the availability call. */
  series: SeriesCheck | null;
}

export function useEventFormChecks({
  open,
  isGuest,
  isAllDay,
  roomId,
  eventDate,
  endDate,
  startLocal,
  durationMinutes,
  ianaTimeZone,
  editingEventId,
  attendeeIds,
  series,
}: UseEventFormChecksArgs) {
  const { getUserById } = useAchilles();
  const { mutateAsync: checkRoomAvailability } = useRoomAvailabilityCheck();
  const [roomConflicts, setRoomConflicts] = useState<RoomConflictResponse[]>([]);
  const [roomCheckFailed, setRoomCheckFailed] = useState(false);

  useEffect(() => {
    if (!open || isGuest || isAllDay || !roomId) {
      setRoomConflicts([]);
      setRoomCheckFailed(false);
      return;
    }
    let cancelled = false;
    checkRoomAvailability(availabilityBody(roomId, series))
      .then((res) => {
        if (!cancelled) {
          setRoomConflicts(res.isAvailable ? [] : res.conflicts);
          setRoomCheckFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRoomConflicts([]);
          setRoomCheckFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    open,
    isGuest,
    isAllDay,
    roomId,
    startLocal,
    ianaTimeZone,
    durationMinutes,
    checkRoomAvailability,
    series,
  ]);

  const availabilityBody = (targetRoomId: string, seriesArgs: SeriesCheck | null): RoomAvailabilityRequestBody => ({
    roomId: targetRoomId,
    // An "all" save sends the shifted series start, so the check must use that start too.
    startLocal: seriesArgs?.start?.startLocal ?? startLocal,
    timeZone: seriesArgs?.start?.timeZone ?? ianaTimeZone,
    durationMinutes: seriesArgs?.start?.durationMinutes ?? durationMinutes,
    excludeEventId: seriesArgs ? seriesArgs.excludeEventId : editingEventId,
    ...(seriesArgs?.rrule ? { rrule: seriesArgs.rrule } : {}),
    ...(seriesArgs?.editScope ? { editScope: seriesArgs.editScope } : {}),
    ...(seriesArgs?.instanceStart ? { instanceStart: seriesArgs.instanceStart } : {}),
  });

  /** After a 409 the check uses the scope the save actually sent, not the pre-save guess. */
  const refreshRoomAvailability = async (targetRoomId: string, seriesArgs: SeriesCheck | null = series) => {
    if (!targetRoomId || isAllDay) return;
    const avail = await checkRoomAvailability(availabilityBody(targetRoomId, seriesArgs)).catch(() => null);
    if (avail) {
      setRoomConflicts(avail.conflicts);
      setRoomCheckFailed(false);
    } else {
      // Old conflicts may be stale and would hide the warning.
      setRoomConflicts([]);
      setRoomCheckFailed(true);
    }
  };

  const slotWindow = useMemo(() => {
    if (isAllDay) {
      const from =
        startOfDayInstant(eventDate, ianaTimeZone) ?? new Date(`${eventDate}T00:00:00.000Z`);
      const nextDay = addDays(endDate >= eventDate ? endDate : eventDate, 1);
      const to = startOfDayInstant(nextDay, ianaTimeZone) ?? new Date(`${nextDay}T00:00:00.000Z`);
      return { fromAt: toWireInstant(from), toAt: toWireInstant(to) };
    }
    const startInst = wallClockToInstant(startLocal, ianaTimeZone) ?? new Date();
    const endInst = new Date(startInst.getTime() + durationMinutes * 60_000);
    return { fromAt: toWireInstant(startInst), toAt: toWireInstant(endInst) };
  }, [isAllDay, eventDate, endDate, startLocal, ianaTimeZone, durationMinutes]);

  const attendeeFreeBusy = useFreeBusy(attendeeIds, slotWindow, {
    enabled: open && !isGuest && attendeeIds.length > 0,
  });

  const attendeeWarnings = useMemo(() => {
    if (!attendeeFreeBusy.data) return [];
    const warnings: string[] = [];
    for (const entry of attendeeFreeBusy.data) {
      const name = getUserById(entry.userId).name;
      if (entry.visibility === 'hidden') {
        warnings.push(`${name}: availability hidden`);
      } else if (entry.busy.length > 0) {
        const slots = entry.busy
          .map((b) => formatInstantRange(b.startAt, b.endAt, ianaTimeZone))
          .join(', ');
        warnings.push(`${name} is busy (${slots})`);
      }
    }
    return warnings;
  }, [attendeeFreeBusy.data, getUserById, ianaTimeZone]);

  return {
    roomConflicts,
    roomCheckFailed,
    refreshRoomAvailability,
    attendeeWarnings,
  };
}

/** Fields the event form renders inline; any other field error belongs on the form itself. */
const DEFAULT_RENDERED_FIELDS: ReadonlySet<string> = new Set([
  'title',
  'startLocal',
  'durationMinutes',
  'startOn',
  'endOn',
  'layer',
  'location',
  'teamId',
  'roomId',
]);

/** A failure that may still have saved the event: no answer (status 0, or no ApiError at all) or a server error. */
export const outcomeUnclear = (err: unknown) => !isApiError(err) || err.status === 0 || err.status >= 500;

export async function handleEventMutationError(
  err: unknown,
  opts: {
    resolvedRoomId: string | null;
    isAllDay: boolean;
    refreshRoomAvailability: (roomId: string) => Promise<void>;
    setFieldErrors: (errors: Record<string, string>) => void;
    setFormError: (msg: string | null) => void;
    /** Inline-rendered fields for this form state (the repeat control only when it is shown). */
    renderedFields?: ReadonlySet<string>;
  }
): Promise<void> {
  if (!isApiError(err)) {
    opts.setFormError('Could not save event.');
    return;
  }
  if (err.status === 409 && err.code === 'room_booking_conflict') {
    if (opts.resolvedRoomId && !opts.isAllDay) {
      await opts.refreshRoomAvailability(opts.resolvedRoomId);
    }
    opts.setFormError('This room is already booked for the selected time.');
    return;
  }
  if (err.status === 409 && err.code === 'conflict') {
    // Only an idempotency-key mismatch carries a user-facing message worth showing verbatim;
    // every other conflict (cancelled event, archived room, the registry default text) keeps
    // the generic wording this branch has always shown.
    opts.setFormError(
      err.message.startsWith('Idempotency-Key')
        ? err.message
        : 'This event was cancelled or its room was archived.',
    );
    return;
  }
  if (err.status === 400 && err.code === 'invalid_request') {
    const rendered = opts.renderedFields ?? DEFAULT_RENDERED_FIELDS;
    const nextFields: Record<string, string> = {};
    const formMessages: string[] = [];
    for (const fe of err.fieldErrors) {
      const field = fe.field.replace(/^\//, '');
      // A field with no place in the form (conference, eventId, a hidden repeat control, ...)
      // shows as the form's general error, never nowhere.
      if (rendered.has(field)) nextFields[field] = fe.message;
      else formMessages.push(fe.message);
    }
    opts.setFieldErrors(nextFields);
    if (formMessages.length > 0) opts.setFormError(formMessages.join(' '));
    else if (err.fieldErrors.length === 0) opts.setFormError(err.message);
    return;
  }
  opts.setFormError(err.message);
}
