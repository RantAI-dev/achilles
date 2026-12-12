import type { EventKind, EventLayer, EventVisibility, RoomColor, ShowAs } from '../calendarStore';
import {
  MAX_ALL_DAY_SPAN_DAYS,
  MAX_DURATION_MINUTES,
  MAX_EVENT_YEAR,
  MIN_EVENT_YEAR,
  parseEventWallClock,
  parseStrictDate,
  resolveTimedSlot,
} from '../calendarTime';
import {
  charLength,
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  hasControlChars,
  parseUuid,
  trimWhitespace,
} from '../http';
import { isValidTimeZone } from './directoryValidate';

export const MAX_EVENTS_BODY_BYTES = 32 * 1024;
const MAX_TITLE_LEN = 200;
const MAX_DESCRIPTION_LEN = 4000;
const MAX_LOCATION_LEN = 200;
const MAX_ATTENDEES = 100;
const MAX_CONFERENCE_BYTES = 2048;

const EVENT_COLORS = new Set<string>(['blue', 'emerald', 'amber', 'sky']);
const EVENT_LAYERS = new Set<string>(['personal', 'team', 'rooms']);
const EVENT_KINDS = new Set<string>(['event', 'ooo']);
const EVENT_SHOW_AS = new Set<string>(['busy', 'tentative', 'free', 'ooo']);
const EVENT_VISIBILITIES = new Set<string>(['default', 'private']);
function hasDescriptionControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20) {
      if (c !== 0x09 && c !== 0x0a && c !== 0x0d) return true;
    } else if (c >= 0x7f && c <= 0x9f) {
      return true;
    }
  }
  return false;
}

export const EVENT_BODY_KEYS = new Set([
  'title',
  'layer',
  'teamId',
  'kind',
  'showAs',
  'visibility',
  'description',
  'location',
  'color',
  'roomId',
  'conference',
  'reminderMinutes',
  'agendaDocId',
  'attendeeIds',
  'rrule',
  'isAllDay',
  'startLocal',
  'timeZone',
  'durationMinutes',
  'startOn',
  'endOn',
]);

const utf8Encoder = new TextEncoder();

export function rejectCalendarBody(init: RequestInit, requestId: string, maxBytes: number): Response | null {
  const contentType = new Headers(init.headers).get('content-type') ?? '';
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (!(mime === 'application/json' || (mime.startsWith('application/') && mime.endsWith('+json')))) {
    return errorResponse('unsupported_media_type', requestId);
  }
  const body = init.body;
  if (typeof body === 'string' && body.length > 0 && utf8Encoder.encode(body).length > maxBytes) {
    return errorResponse('payload_too_large', requestId);
  }
  return null;
}

function hasControlCharsInJson(value: unknown): boolean {
  if (typeof value === 'string') return hasDescriptionControlChars(value);
  if (Array.isArray(value)) return value.some(hasControlCharsInJson);
  if (value !== null && typeof value === 'object') {
    return Object.values(value).some(hasControlCharsInJson);
  }
  return false;
}

export interface ValidatedEventData {
  title: string;
  layer: EventLayer;
  teamId: string | null;
  kind: EventKind;
  showAs: ShowAs;
  visibility: EventVisibility;
  description: string;
  location: string;
  color: RoomColor;
  roomId: string | null;
  conference: Record<string, unknown> | null;
  reminderMinutes: number | null;
  agendaDocId: string | null;
  attendeeIds: string[];
  isAllDay: boolean;
  startLocal: string | null;
  timeZone: string | null;
  durationMinutes: number | null;
  startAt: string | null;
  endAt: string | null;
  startAtMs: number | null;
  endAtMs: number | null;
  startOn: string | null;
  endOn: string | null;
}

export interface RawEventInput {
  title: unknown;
  layer: unknown;
  teamId: unknown;
  kind: unknown;
  showAs: unknown;
  visibility: unknown;
  description: unknown;
  location: unknown;
  color: unknown;
  roomId: unknown;
  conference: unknown;
  /** Optional: create and PATCH both pass it; a missing value reads as no reminder. */
  reminderMinutes?: unknown;
  agendaDocId: unknown;
  attendeeIds: unknown;
  isAllDay: unknown;
  startLocal: unknown;
  timeZone: unknown;
  durationMinutes: unknown;
  startOn: unknown;
  endOn: unknown;
}

/** Whether a conference value names an Achilles meeting, as the server reads it. */
export function isAchillesConference(conf: Record<string, unknown> | null | undefined): boolean {
  return !!conf && conf.provider === 'achilles' && typeof conf.meetingId === 'string';
}

/** Whole-object JSON equality, without depending on key order: the server compares conference objects as values. */
export function sameConference(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameConference(v, b[i]));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  return (
    keysA.length === keysB.length &&
    keysA.every((k) => Object.hasOwn(b, k) && sameConference((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}

function pushErr(map: Map<string, FieldError>, field: string, code: string, message: string): void {
  if (!map.has(field)) {
    map.set(field, fieldError(field, code, message));
  }
}

export function validateEventInput(
  raw: RawEventInput,
  initialErrors: FieldError[] = []
): { ok: true; value: ValidatedEventData } | { ok: false; errors: FieldError[] } {
  const errMap = new Map<string, FieldError>();
  for (const e of initialErrors) {
    if (!errMap.has(e.field)) errMap.set(e.field, e);
  }

  let title = '';
  if (raw.title === undefined) {
    pushErr(errMap, '/title', 'required', 'title is required.');
  } else if (raw.title === null) {
    pushErr(errMap, '/title', 'invalid', 'title cannot be null.');
  } else if (typeof raw.title !== 'string') {
    pushErr(errMap, '/title', 'invalid_type', 'title must be a string.');
  } else {
    const trimmed = trimWhitespace(raw.title);
    if (trimmed.length === 0 || charLength(trimmed) > MAX_TITLE_LEN || hasControlChars(trimmed)) {
      pushErr(errMap, '/title', 'invalid', 'Use 1 to 200 characters without control characters.');
    } else {
      title = trimmed;
    }
  }

  let layer: EventLayer = 'personal';
  if (raw.layer === null) {
    pushErr(errMap, '/layer', 'invalid', 'layer cannot be null.');
  } else if (raw.layer !== undefined) {
    if (typeof raw.layer !== 'string') {
      pushErr(errMap, '/layer', 'invalid_type', 'layer must be a string.');
    } else if (!EVENT_LAYERS.has(raw.layer)) {
      pushErr(errMap, '/layer', 'invalid', 'Use "personal", "team", or "rooms".');
    } else {
      layer = raw.layer as EventLayer;
    }
  }

  let teamId: string | null = null;
  if (raw.teamId !== undefined && raw.teamId !== null) {
    if (typeof raw.teamId !== 'string') {
      pushErr(errMap, '/teamId', 'invalid_type', 'teamId must be a string.');
    } else {
      const parsed = parseUuid(raw.teamId);
      if (!parsed) pushErr(errMap, '/teamId', 'invalid', 'teamId must be a UUID.');
      else teamId = parsed;
    }
  }

  let kind: EventKind = 'event';
  if (raw.kind === null) {
    pushErr(errMap, '/kind', 'invalid', 'kind cannot be null.');
  } else if (raw.kind !== undefined) {
    if (typeof raw.kind !== 'string') {
      pushErr(errMap, '/kind', 'invalid_type', 'kind must be a string.');
    } else if (!EVENT_KINDS.has(raw.kind)) {
      pushErr(errMap, '/kind', 'invalid', 'Use "event" or "ooo".');
    } else {
      kind = raw.kind as EventKind;
    }
  }

  let showAs: ShowAs = kind === 'ooo' ? 'ooo' : 'busy';
  if (raw.showAs === null) {
    pushErr(errMap, '/showAs', 'invalid', 'showAs cannot be null.');
  } else if (raw.showAs !== undefined) {
    if (typeof raw.showAs !== 'string') {
      pushErr(errMap, '/showAs', 'invalid_type', 'showAs must be a string.');
    } else if (!EVENT_SHOW_AS.has(raw.showAs)) {
      pushErr(errMap, '/showAs', 'invalid', 'Use "busy", "tentative", "free", or "ooo".');
    } else {
      showAs = raw.showAs as ShowAs;
    }
  }

  if (kind === 'ooo' && showAs !== 'ooo') {
    pushErr(errMap, '/showAs', 'invalid', 'OOO events must use showAs "ooo".');
  } else if (kind !== 'ooo' && showAs === 'ooo') {
    pushErr(errMap, '/showAs', 'invalid', 'Only OOO events may use showAs "ooo".');
  }

  if (kind === 'ooo' && layer !== 'personal') {
    pushErr(errMap, '/layer', 'invalid', 'OOO events must be on the personal layer.');
  }

  if (layer === 'team' && teamId === null) {
    pushErr(errMap, '/teamId', 'required', 'teamId is required for team events.');
  } else if (layer !== 'team' && teamId !== null) {
    pushErr(errMap, '/teamId', 'invalid', 'teamId is only allowed on team events.');
  }

  let visibility: EventVisibility = 'default';
  if (raw.visibility === null) {
    pushErr(errMap, '/visibility', 'invalid', 'visibility cannot be null.');
  } else if (raw.visibility !== undefined) {
    if (typeof raw.visibility !== 'string') {
      pushErr(errMap, '/visibility', 'invalid_type', 'visibility must be a string.');
    } else if (!EVENT_VISIBILITIES.has(raw.visibility)) {
      pushErr(errMap, '/visibility', 'invalid', 'Use "default" or "private".');
    } else {
      visibility = raw.visibility as EventVisibility;
    }
  }

  let description = '';
  if (raw.description === null) {
    pushErr(errMap, '/description', 'invalid', 'description cannot be null.');
  } else if (raw.description !== undefined) {
    if (typeof raw.description !== 'string') {
      pushErr(errMap, '/description', 'invalid_type', 'description must be a string.');
    } else if (charLength(raw.description) > MAX_DESCRIPTION_LEN || hasDescriptionControlChars(raw.description)) {
      pushErr(errMap, '/description', 'invalid', 'Use at most 4000 characters without control characters.');
    } else {
      description = raw.description;
    }
  }

  let location = '';
  if (raw.location === null) {
    pushErr(errMap, '/location', 'invalid', 'location cannot be null.');
  } else if (raw.location !== undefined) {
    if (typeof raw.location !== 'string') {
      pushErr(errMap, '/location', 'invalid_type', 'location must be a string.');
    } else {
      const trimmed = trimWhitespace(raw.location);
      if (charLength(trimmed) > MAX_LOCATION_LEN || hasControlChars(trimmed)) {
        pushErr(errMap, '/location', 'invalid', 'Use at most 200 characters without control characters.');
      } else {
        location = trimmed;
      }
    }
  }

  let color: RoomColor = 'blue';
  if (raw.color === null) {
    pushErr(errMap, '/color', 'invalid', 'color cannot be null.');
  } else if (raw.color !== undefined) {
    if (typeof raw.color !== 'string') {
      pushErr(errMap, '/color', 'invalid_type', 'color must be a string.');
    } else if (!EVENT_COLORS.has(raw.color)) {
      pushErr(errMap, '/color', 'invalid', 'Use "blue", "emerald", "amber", or "sky".');
    } else {
      color = raw.color as RoomColor;
    }
  }

  let roomId: string | null = null;
  if (raw.roomId !== undefined && raw.roomId !== null) {
    if (typeof raw.roomId !== 'string') {
      pushErr(errMap, '/roomId', 'invalid_type', 'roomId must be a string.');
    } else {
      const parsed = parseUuid(raw.roomId);
      if (!parsed) pushErr(errMap, '/roomId', 'invalid', 'roomId must be a UUID.');
      else roomId = parsed;
    }
  }

  let isAllDay = false;
  if (raw.isAllDay === null) {
    pushErr(errMap, '/isAllDay', 'invalid', 'isAllDay cannot be null.');
  } else if (raw.isAllDay !== undefined) {
    if (typeof raw.isAllDay !== 'boolean') {
      pushErr(errMap, '/isAllDay', 'invalid_type', 'isAllDay must be a boolean.');
    } else {
      isAllDay = raw.isAllDay;
    }
  }

  if (layer === 'rooms' && roomId === null) {
    pushErr(errMap, '/roomId', 'required', 'roomId is required for rooms events.');
  } else if (kind === 'ooo' && roomId !== null) {
    pushErr(errMap, '/roomId', 'invalid', 'OOO events cannot book a room.');
  } else if (isAllDay && roomId !== null) {
    pushErr(errMap, '/roomId', 'invalid', 'All-day events cannot book a room.');
  }

  let conference: Record<string, unknown> | null = null;
  if (raw.conference !== undefined && raw.conference !== null) {
    if (typeof raw.conference !== 'object' || Array.isArray(raw.conference)) {
      pushErr(errMap, '/conference', 'invalid_type', 'conference must be a JSON object.');
    } else if (
      hasControlCharsInJson(raw.conference) ||
      utf8Encoder.encode(JSON.stringify(raw.conference)).length > MAX_CONFERENCE_BYTES
    ) {
      pushErr(errMap, '/conference', 'invalid', 'conference must be at most 2048 bytes without control characters.');
    } else {
      conference = raw.conference as Record<string, unknown>;
    }
  }
  // An out-of-office event has no Achilles meeting; another provider's link stays.
  if (kind === 'ooo' && isAchillesConference(conference)) conference = null;

  // Reminders are series-wide minutes before start. Out-of-office never reminds.
  let reminderMinutes: number | null = null;
  if (raw.reminderMinutes !== undefined && raw.reminderMinutes !== null) {
    if (typeof raw.reminderMinutes !== 'number') {
      pushErr(errMap, '/reminderMinutes', 'invalid_type', 'reminderMinutes must be a whole number of minutes or null.');
    } else if (!Number.isInteger(raw.reminderMinutes) || raw.reminderMinutes < 0 || raw.reminderMinutes > 40320) {
      pushErr(errMap, '/reminderMinutes', 'invalid', 'reminderMinutes must be between 0 and 40320.');
    } else if (kind === 'ooo') {
      pushErr(errMap, '/reminderMinutes', 'invalid', 'Out-of-office events have no reminder.');
    } else {
      reminderMinutes = raw.reminderMinutes;
    }
  }

  let agendaDocId: string | null = null;
  if (raw.agendaDocId !== undefined && raw.agendaDocId !== null) {
    if (typeof raw.agendaDocId !== 'string') {
      pushErr(errMap, '/agendaDocId', 'invalid_type', 'agendaDocId must be a string.');
    } else {
      const parsed = parseUuid(raw.agendaDocId);
      if (!parsed) pushErr(errMap, '/agendaDocId', 'invalid', 'agendaDocId must be a UUID.');
      else agendaDocId = parsed;
    }
  }

  const attendeeIds: string[] = [];
  if (raw.attendeeIds === null) {
    pushErr(errMap, '/attendeeIds', 'invalid', 'attendeeIds cannot be null.');
  } else if (raw.attendeeIds !== undefined) {
    if (!Array.isArray(raw.attendeeIds)) {
      pushErr(errMap, '/attendeeIds', 'invalid_type', 'attendeeIds must be an array.');
    } else if (raw.attendeeIds.length > MAX_ATTENDEES) {
      pushErr(errMap, '/attendeeIds', 'invalid', 'Use at most 100 attendees.');
    } else {
      const seen = new Set<string>();
      for (let i = 0; i < raw.attendeeIds.length; i += 1) {
        const item = raw.attendeeIds[i];
        if (typeof item !== 'string') {
          pushErr(errMap, `/attendeeIds/${i}`, 'invalid_type', 'Attendee id must be a string.');
          continue;
        }
        const parsed = parseUuid(item);
        if (!parsed) {
          pushErr(errMap, `/attendeeIds/${i}`, 'invalid', 'Attendee id must be a UUID.');
          continue;
        }
        if (seen.has(parsed)) {
          pushErr(errMap, `/attendeeIds/${i}`, 'invalid', 'Duplicate attendee id.');
          continue;
        }
        seen.add(parsed);
        attendeeIds.push(parsed);
      }
    }
  }

  let startLocal: string | null = null;
  let timeZone: string | null = null;
  let durationMinutes: number | null = null;
  let startAt: string | null = null;
  let endAt: string | null = null;
  let startAtMs: number | null = null;
  let endAtMs: number | null = null;
  let startOn: string | null = null;
  let endOn: string | null = null;

  if (!isAllDay) {
    if (raw.startOn !== undefined && raw.startOn !== null) {
      pushErr(errMap, '/startOn', 'invalid', 'startOn is only allowed for all-day events.');
    }
    if (raw.endOn !== undefined && raw.endOn !== null) {
      pushErr(errMap, '/endOn', 'invalid', 'endOn is only allowed for all-day events.');
    }

    if (raw.startLocal === undefined || raw.startLocal === null) {
      pushErr(errMap, '/startLocal', 'required', 'startLocal is required.');
    } else if (typeof raw.startLocal !== 'string') {
      pushErr(errMap, '/startLocal', 'invalid_type', 'startLocal must be a string.');
    } else {
      const parsed = parseEventWallClock(raw.startLocal);
      if (!parsed) pushErr(errMap, '/startLocal', 'invalid', 'Use YYYY-MM-DDTHH:MM:SS between 2000 and 2099.');
      else startLocal = parsed;
    }

    if (raw.timeZone === undefined || raw.timeZone === null) {
      pushErr(errMap, '/timeZone', 'required', 'timeZone is required.');
    } else if (typeof raw.timeZone !== 'string') {
      pushErr(errMap, '/timeZone', 'invalid_type', 'timeZone must be a string.');
    } else if (!isValidTimeZone(raw.timeZone)) {
      pushErr(errMap, '/timeZone', 'invalid', 'Use an allowed IANA time zone name.');
    } else {
      timeZone = raw.timeZone;
    }

    if (raw.durationMinutes === undefined || raw.durationMinutes === null) {
      pushErr(errMap, '/durationMinutes', 'required', 'durationMinutes is required.');
    } else if (typeof raw.durationMinutes !== 'number' || !Number.isInteger(raw.durationMinutes)) {
      pushErr(errMap, '/durationMinutes', 'invalid_type', 'durationMinutes must be an integer.');
    } else if (raw.durationMinutes < 1 || raw.durationMinutes > MAX_DURATION_MINUTES) {
      pushErr(errMap, '/durationMinutes', 'invalid', 'Use an integer from 1 to 10080.');
    } else {
      durationMinutes = raw.durationMinutes;
    }

    if (startLocal && timeZone && durationMinutes !== null) {
      const resolved = resolveTimedSlot(startLocal, timeZone, durationMinutes);
      if (!resolved) {
        pushErr(errMap, '/startLocal', 'invalid', 'Could not resolve startLocal in timeZone.');
      } else {
        startAt = resolved.startAt;
        endAt = resolved.endAt;
        startAtMs = resolved.startAtMs;
        endAtMs = resolved.endAtMs;
      }
    }
  } else {
    if (raw.startLocal !== undefined && raw.startLocal !== null) {
      pushErr(errMap, '/startLocal', 'invalid', 'startLocal is not allowed for all-day events.');
    }
    if (raw.timeZone !== undefined && raw.timeZone !== null) {
      pushErr(errMap, '/timeZone', 'invalid', 'timeZone is not allowed for all-day events.');
    }
    if (raw.durationMinutes !== undefined && raw.durationMinutes !== null) {
      pushErr(errMap, '/durationMinutes', 'invalid', 'durationMinutes is not allowed for all-day events.');
    }

    let startParsed: ReturnType<typeof parseStrictDate> = null;
    if (raw.startOn === undefined || raw.startOn === null) {
      pushErr(errMap, '/startOn', 'required', 'startOn is required.');
    } else if (typeof raw.startOn !== 'string') {
      pushErr(errMap, '/startOn', 'invalid_type', 'startOn must be a string.');
    } else {
      startParsed = parseStrictDate(raw.startOn, { minYear: MIN_EVENT_YEAR, maxYear: MAX_EVENT_YEAR });
      if (!startParsed) pushErr(errMap, '/startOn', 'invalid', 'Use YYYY-MM-DD between 2000 and 2099.');
      else startOn = raw.startOn;
    }

    let endParsed: ReturnType<typeof parseStrictDate> = null;
    if (raw.endOn === undefined || raw.endOn === null) {
      endOn = startOn;
      endParsed = startParsed;
    } else if (typeof raw.endOn !== 'string') {
      pushErr(errMap, '/endOn', 'invalid_type', 'endOn must be a string.');
    } else {
      endParsed = parseStrictDate(raw.endOn, { minYear: MIN_EVENT_YEAR, maxYear: MAX_EVENT_YEAR });
      if (!endParsed) pushErr(errMap, '/endOn', 'invalid', 'Use YYYY-MM-DD between 2000 and 2099.');
      else endOn = raw.endOn;
    }

    if (startParsed && endParsed) {
      const spanDays = endParsed.dayIndex - startParsed.dayIndex;
      if (spanDays < 0 || spanDays > MAX_ALL_DAY_SPAN_DAYS) {
        pushErr(errMap, '/endOn', 'invalid', 'endOn must be on or after startOn and within 365 days.');
      }
    }
  }

  if (errMap.size > 0) {
    return { ok: false, errors: [...errMap.values()] };
  }

  return {
    ok: true,
    value: {
      title,
      layer,
      teamId,
      kind,
      showAs,
      visibility,
      description,
      location,
      color,
      roomId,
      conference,
      reminderMinutes,
      agendaDocId,
      attendeeIds,
      isAllDay,
      startLocal,
      timeZone,
      durationMinutes,
      startAt,
      endAt,
      startAtMs,
      endAtMs,
      startOn,
      endOn,
    },
  };
}

export function collectEventUnknownFields(obj: Record<string, unknown>): FieldError[] {
  return collectUnknownFields(obj, EVENT_BODY_KEYS);
}
