import { type CalendarEventRecord, requireCalendarCaller } from '../calendarStore';
import { findHoldConflicts, type RoomHold, roomHolds } from '../calendarHolds';
import { parseRule, type Rule, type SeriesStart } from '../../lib/rrule';
import { formatIsoInstant } from '../../lib/rrule/date';
import {
  intervalsOverlap,
  MAX_DURATION_MINUTES,
  MAX_WINDOW_MS,
  parseEventWallClock,
  parseRfc3339Instant,
  resolveTimedSlot,
} from '../calendarTime';
import {
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  parsePageQuery,
  parseRawQuery,
  parseUuid,
  readJsonObject,
  rejectBody,
} from '../http';
import type { RequestContext } from './auth';
import { occurrenceSpans, parseRuleField } from './calendarEventsShared';
import { isExceptionRecord } from '../calendarSeriesRows';
import { isValidTimeZone } from './directoryValidate';

const ROOM_AVAILABILITY_KEYS = new Set([
  'roomId',
  'startLocal',
  'timeZone',
  'durationMinutes',
  'excludeEventId',
  'rrule',
  'editScope',
  'instanceStart',
]);

type AvailabilityScope = 'this' | 'following' | 'all';

/** Which holds an availability check ignores: the excluded event's own, as an edit with a scope replaces them. */
function ignoredHolds(
  excluded: CalendarEventRecord | undefined,
  scope: AvailabilityScope | null,
  instanceMs: number | null,
): (h: Pick<RoomHold, 'familyId' | 'key' | 'recordId'>) => boolean {
  if (!excluded) return () => false;
  // As the server's query: holds of the excluded row and of rows whose series it is. An exception row
  // is no row's series, so excluding one ignores only its own hold.
  const owned = isExceptionRecord(excluded)
    ? (h: Pick<RoomHold, 'recordId'>) => h.recordId === excluded.id
    : (h: Pick<RoomHold, 'familyId'>) => h.familyId === excluded.id;
  if (scope === null || scope === 'all') return owned;
  const key = instanceMs === null ? null : formatIsoInstant(instanceMs);
  if (scope === 'this') return (h) => owned(h) && h.key === key;
  return (h) => owned(h) && h.key !== null && Date.parse(h.key) >= instanceMs!;
}

/**
 * The stored occurrences a "following" or "all" edit replaces, for a check that leaves out rrule: the form
 * sends no rule until its series has loaded. Empty unless the caller organizes a timed series master.
 */
function storedTailSpans(
  excluded: CalendarEventRecord | undefined,
  scope: AvailabilityScope | null,
  instanceMs: number | null,
): { startAtMs: number; endAtMs: number }[] {
  if (!excluded || excluded.rrule === null || excluded.seriesId !== null || excluded.isAllDay) return [];
  if (scope !== 'following' && scope !== 'all') return [];
  if (excluded.startLocal === null || excluded.timeZone === null || excluded.durationMinutes === null) return [];
  const start: SeriesStart = {
    kind: 'timed',
    startLocal: excluded.startLocal,
    timeZone: excluded.timeZone,
    durationMinutes: excluded.durationMinutes,
  };
  // The expansion counts from the stored start, so COUNT and UNTIL keep the series' own last date. The
  // 'stored' mode skips the input caps, as the server's parse_stored_rule does, so both doors expand the same dates.
  const parsed = parseRule(excluded.rrule, start, excluded.roomId !== null, 'stored');
  if (!parsed.ok) return [];
  return occurrenceSpans(parsed.rule, start).filter((s) => scope === 'all' || s.startAtMs >= instanceMs!);
}

function encodeTimelineCursor(startAt: string, bookingId: string): string {
  const raw = `${startAt}|${bookingId}`;
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeTimelineCursor(raw: string): { startAt: string; bookingId: string } | null {
  try {
    const pad = raw.length % 4 === 0 ? '' : '='.repeat(4 - (raw.length % 4));
    const decoded = atob(raw.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const sep = decoded.indexOf('|');
    if (sep === -1) return null;
    const startAt = decoded.slice(0, sep);
    const bookingIdRaw = decoded.slice(sep + 1);
    if (parseRfc3339Instant(startAt) === null) return null;
    const bookingId = parseUuid(bookingIdRaw);
    if (!bookingId) return null;
    return { startAt, bookingId };
  } catch {
    return null;
  }
}

export async function handleRoomAvailability(ctx: RequestContext): Promise<Response> {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;

  const rejected = rejectBody(ctx.init, ctx.requestId);
  if (rejected) return rejected;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'Request body must be a JSON object.' });
  }

  const errors: FieldError[] = collectUnknownFields(obj, ROOM_AVAILABILITY_KEYS);
  for (const key of ['roomId', 'startLocal', 'timeZone', 'durationMinutes'] as const) {
    if (!(key in obj)) {
      errors.push(fieldError(`/${key}`, 'required', `${key} is required.`));
    }
  }

  let roomId = '';
  if ('roomId' in obj) {
    if (typeof obj.roomId !== 'string') {
      errors.push(fieldError('/roomId', 'invalid_type', 'roomId must be a string.'));
    } else {
      const parsed = parseUuid(obj.roomId);
      if (!parsed) errors.push(fieldError('/roomId', 'invalid', 'roomId must be a UUID.'));
      else roomId = parsed;
    }
  }

  let startLocal = '';
  if ('startLocal' in obj) {
    if (typeof obj.startLocal !== 'string') {
      errors.push(fieldError('/startLocal', 'invalid_type', 'startLocal must be a string.'));
    } else {
      const parsed = parseEventWallClock(obj.startLocal);
      if (!parsed) errors.push(fieldError('/startLocal', 'invalid', 'Use YYYY-MM-DDTHH:MM:SS.'));
      else startLocal = parsed;
    }
  }

  let timeZone = '';
  if ('timeZone' in obj) {
    if (typeof obj.timeZone !== 'string') {
      errors.push(fieldError('/timeZone', 'invalid_type', 'timeZone must be a string.'));
    } else if (!isValidTimeZone(obj.timeZone)) {
      errors.push(fieldError('/timeZone', 'invalid', 'Use an allowed IANA time zone name.'));
    } else {
      timeZone = obj.timeZone;
    }
  }

  let durationMinutes = 0;
  if ('durationMinutes' in obj) {
    if (typeof obj.durationMinutes !== 'number' || !Number.isInteger(obj.durationMinutes)) {
      errors.push(fieldError('/durationMinutes', 'invalid_type', 'durationMinutes must be an integer.'));
    } else if (obj.durationMinutes < 1 || obj.durationMinutes > MAX_DURATION_MINUTES) {
      errors.push(fieldError('/durationMinutes', 'invalid', 'Use an integer from 1 to 10080.'));
    } else {
      durationMinutes = obj.durationMinutes;
    }
  }

  let excludeEventId: string | null = null;
  if ('excludeEventId' in obj && obj.excludeEventId !== null) {
    if (typeof obj.excludeEventId !== 'string') {
      errors.push(fieldError('/excludeEventId', 'invalid_type', 'excludeEventId must be a string.'));
    } else {
      const parsed = parseUuid(obj.excludeEventId);
      if (!parsed) errors.push(fieldError('/excludeEventId', 'invalid', 'excludeEventId must be a UUID.'));
      else excludeEventId = parsed;
    }
  }

  // The series fields are checked as the edit scope is checked on a PATCH (queries.rs): scope needs an excluded event.
  let scope: AvailabilityScope | null = null;
  let instanceMs: number | null = null;
  let rule: Rule | null = null;
  const start: SeriesStart = { kind: 'timed', startLocal, timeZone, durationMinutes };
  if ('editScope' in obj) {
    if (excludeEventId === null) errors.push(fieldError('/editScope', 'invalid', 'editScope requires excludeEventId.'));
    if (obj.editScope === 'this' || obj.editScope === 'following' || obj.editScope === 'all') scope = obj.editScope;
    else errors.push(fieldError('/editScope', 'invalid', 'Use "this", "following", or "all".'));
  }
  if (scope === null && 'instanceStart' in obj) {
    errors.push(fieldError('/instanceStart', 'invalid', 'instanceStart requires editScope.'));
  } else if (scope === 'all' && 'instanceStart' in obj) {
    errors.push(fieldError('/instanceStart', 'invalid', 'instanceStart is not allowed with editScope "all".'));
  } else if (scope === 'this' || scope === 'following') {
    const ms = typeof obj.instanceStart === 'string' ? parseRfc3339Instant(obj.instanceStart) : null;
    if (!('instanceStart' in obj)) errors.push(fieldError('/instanceStart', 'required', 'instanceStart is required with editScope "this" or "following".'));
    else if (ms === null) errors.push(fieldError('/instanceStart', 'invalid_format', 'Use an RFC 3339 instant.'));
    else instanceMs = ms;
  }
  if (scope === 'this' && 'rrule' in obj) {
    errors.push(fieldError('/rrule', 'invalid', 'rrule is not allowed with editScope "this".'));
  }
  if (errors.length === 0 && 'rrule' in obj && obj.rrule !== null) {
    const parsed = parseRuleField(obj.rrule, start, true);
    if (!parsed.ok) errors.push(...parsed.errors);
    else rule = parsed.rule;
  }

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const room = ctx.store.calendar.rooms.get(roomId);
  if (!room || room.orgId !== auth.caller.orgId) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (room.archivedAt !== null) {
    return errorResponse('conflict', ctx.requestId, { message: 'Meeting room is archived.' });
  }

  const slot = resolveTimedSlot(startLocal, timeZone, durationMinutes);
  if (!slot) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/startLocal', 'invalid', 'Could not resolve startLocal in timeZone.')],
    });
  }

  let excluded: CalendarEventRecord | undefined;
  if (excludeEventId) {
    const found = ctx.store.calendar.events.get(excludeEventId);
    if (found && found.orgId === auth.caller.orgId && found.organizerId === auth.caller.userId) {
      excluded = found;
    }
  }

  const spans = rule
    ? occurrenceSpans(rule, start)
    : [{ startAtMs: slot.startAtMs, endAtMs: slot.endAtMs }, ...storedTailSpans(excluded, scope, instanceMs)];
  const ignore = ignoredHolds(excluded, scope, instanceMs);
  const found = new Map<string, RoomHold>();
  for (const span of spans) {
    for (const h of findHoldConflicts(ctx.store.calendar.events.values(), auth.caller.orgId, room.id, span.startAtMs, span.endAtMs, ignore)) {
      found.set(h.holdId, h);
    }
  }
  const conflicts = [...found.values()]
    .sort((a, b) => a.startAtMs - b.startAtMs)
    .map((b) => ({
      startAt: b.startAt,
      endAt: b.endAt,
      bookedById: b.bookedById,
      bookedByDisplayName: ctx.store.users.get(b.bookedById)?.displayName ?? '',
    }));

  return jsonResponse(
    {
      roomId: room.id,
      isAvailable: conflicts.length === 0,
      conflicts,
    },
    200,
    ctx.requestId
  );
}

export function handleRoomTimeline(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;

  const query = parseRawQuery(ctx.rawQuery);
  const errors: FieldError[] = [];

  let fromAtMs: number | null = null;
  if (query.invalidKeys.has('fromAt') || !query.values.has('fromAt')) {
    errors.push(fieldError('fromAt', query.values.has('fromAt') ? 'invalid' : 'required', 'fromAt is required.'));
  } else {
    fromAtMs = parseRfc3339Instant(query.values.get('fromAt') ?? '');
    if (fromAtMs === null) {
      errors.push(fieldError('fromAt', 'invalid', 'Use an RFC 3339 instant.'));
    }
  }

  let toAtMs: number | null = null;
  if (query.invalidKeys.has('toAt') || !query.values.has('toAt')) {
    errors.push(fieldError('toAt', query.values.has('toAt') ? 'invalid' : 'required', 'toAt is required.'));
  } else {
    toAtMs = parseRfc3339Instant(query.values.get('toAt') ?? '');
    if (toAtMs === null) {
      errors.push(fieldError('toAt', 'invalid', 'Use an RFC 3339 instant.'));
    }
  }

  if (fromAtMs !== null && toAtMs !== null) {
    if (toAtMs <= fromAtMs || toAtMs - fromAtMs > MAX_WINDOW_MS) {
      errors.push(fieldError('toAt', 'invalid', 'toAt must be after fromAt and within 93 days.'));
    }
  }

  let roomIdFilter: string | null = null;
  if (query.invalidKeys.has('roomId')) {
    errors.push(fieldError('roomId', 'invalid', 'roomId must be a UUID.'));
  } else if (query.values.has('roomId')) {
    const parsed = parseUuid(query.values.get('roomId') ?? '');
    if (!parsed) errors.push(fieldError('roomId', 'invalid', 'roomId must be a UUID.'));
    else roomIdFilter = parsed;
  }

  const queryWithoutCursor = {
    values: new Map(query.values),
    invalidKeys: new Set(query.invalidKeys),
  };
  queryWithoutCursor.values.delete('cursor');
  queryWithoutCursor.invalidKeys.delete('cursor');
  const pageRes = parsePageQuery(queryWithoutCursor, { strictDecodeKeys: ['limit'] });
  if (!pageRes.ok) {
    errors.push(...pageRes.errors);
  }

  let after: { startAt: string; bookingId: string } | null = null;
  if (query.invalidKeys.has('cursor')) {
    errors.push(fieldError('cursor', 'invalid', 'Use the nextCursor of a previous page.'));
  } else if (query.values.has('cursor')) {
    const decoded = decodeTimelineCursor(query.values.get('cursor') ?? '');
    if (!decoded) errors.push(fieldError('cursor', 'invalid', 'Use the nextCursor of a previous page.'));
    else after = decoded;
  }

  if (errors.length > 0 || !pageRes.ok || fromAtMs === null || toAtMs === null) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const matching = roomHolds(ctx.store.calendar.events.values(), auth.caller.orgId, roomIdFilter).filter((b) => {
    if (b.orgId !== auth.caller.orgId) return false;
    if (roomIdFilter && b.roomId !== roomIdFilter) return false;
    return intervalsOverlap(b.startAtMs, b.endAtMs, fromAtMs!, toAtMs!);
  });

  matching.sort((a, b) =>
    a.startAt !== b.startAt
      ? a.startAt < b.startAt
        ? -1
        : 1
      : a.holdId < b.holdId
        ? -1
        : a.holdId > b.holdId
          ? 1
          : 0
  );

  const filtered = after
    ? matching.filter((b) => b.startAt > after!.startAt || (b.startAt === after!.startAt && b.holdId > after!.bookingId))
    : matching;
  const limit = pageRes.page.limit;
  const hasMore = filtered.length > limit;
  const pageItems = hasMore ? filtered.slice(0, limit) : filtered;

  const data = pageItems.map((b) => {
    const event = ctx.store.calendar.events.get(b.recordId);
    const isAttendee = event ? event.attendees.some((a) => a.userId === auth.caller.userId) : false;
    const fullAccess =
      event !== undefined &&
      (event.organizerId === auth.caller.userId || isAttendee || event.layer === 'rooms');
    return {
      roomId: b.roomId,
      startAt: b.startAt,
      endAt: b.endAt,
      bookedById: b.bookedById,
      bookedByDisplayName: ctx.store.users.get(b.bookedById)?.displayName ?? '',
      eventId: fullAccess ? event.id : null,
      title: fullAccess ? event.title : null,
    };
  });

  const nextCursor =
    hasMore && pageItems.length > 0
      ? encodeTimelineCursor(pageItems[pageItems.length - 1].startAt, pageItems[pageItems.length - 1].holdId)
      : null;

  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}
