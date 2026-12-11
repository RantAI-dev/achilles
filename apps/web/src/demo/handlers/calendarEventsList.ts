// GET /v1/calendar/events: the rows a window shows, sorted and paged the way the server pages them
// (docs/calendar-meetings.md "Calendar"). A series contributes one row per visible occurrence.
import { hasCalendarRemoval, rowsIncludingCancelled } from '../calendarCancelledRows';
import { type SeriesRow, rowsOf } from '../calendarSeriesRows';
import { type CalendarEventRecord, isUserInTeam, requireCalendarCaller } from '../calendarStore';
import { MAX_WINDOW_MS, parseRfc3339Instant } from '../calendarTime';
import { errorResponse, type FieldError, fieldError, jsonResponse, parsePageQuery, parseRawQuery, parseUuid } from '../http';
import type { RequestContext } from './auth';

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

/** Rust `sort_at` for a row: `startAt` for timed, `startOn` at 00:00Z for all-day. */
function rowSortAt(row: SeriesRow): string {
  return row.event.isAllDay && row.startOn !== null ? `${row.startOn}T00:00:00.000Z` : row.startAt;
}

function isVisibleToCaller(ctx: RequestContext, ev: CalendarEventRecord, caller: { userId: string; orgId: string; role: string }): boolean {
  const isOwnOrInvited = ev.organizerId === caller.userId || ev.attendees.some((a) => a.userId === caller.userId);
  const isVisibleTeam =
    caller.role !== 'guest' &&
    ev.layer === 'team' &&
    ev.visibility === 'default' &&
    ev.teamId !== null &&
    isUserInTeam(ctx.store, caller.orgId, ev.teamId, caller.userId);
  return isOwnOrInvited || isVisibleTeam;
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

  let includeCancelled = false;
  if (query.invalidKeys.has('includeCancelled')) {
    errors.push(fieldError('includeCancelled', 'invalid', 'Use "true" or "false".'));
  } else if (query.values.get('includeCancelled') === 'true') {
    includeCancelled = true;
  } else if (query.values.has('includeCancelled') && query.values.get('includeCancelled') !== 'false') {
    errors.push(fieldError('includeCancelled', 'invalid', 'Use "true" or "false".'));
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
  const window = { fromMs: fromAtMs, toMs: toAtMs };
  const all = [...ctx.store.calendar.events.values()];
  const matching: { row: SeriesRow; sortAt: string }[] = [];
  for (const ev of ctx.store.calendar.events.values()) {
    if (ev.orgId !== auth.caller.orgId) continue;
    if (!includeCancelled && ev.cancelledAt !== null) continue;
    if (includeCancelled && ev.cancelledAt !== null) {
      // The server's cancelled branch: organizer or attendee of this row only (no team branch),
      // minus the caller's own removals of the row or its master.
      const involved = ev.organizerId === auth.caller.userId || ev.attendees.some((a) => a.userId === auth.caller.userId);
      if (!involved) continue;
      if (hasCalendarRemoval(ctx.store.calendar.eventRemovals, auth.caller.orgId, auth.caller.userId, ev.id, ev.seriesId)) continue;
      for (const row of rowsIncludingCancelled(ev, all, callerTz, window)) {
        matching.push({ row, sortAt: rowSortAt(row) });
      }
      continue;
    }
    if (!isVisibleToCaller(ctx, ev, auth.caller)) continue;
    const rows = includeCancelled ? rowsIncludingCancelled(ev, all, callerTz, window) : rowsOf(ev, all, callerTz, window);
    for (const row of rows) {
      matching.push({ row, sortAt: rowSortAt(row) });
    }
  }

  matching.sort((a, b) =>
    a.sortAt !== b.sortAt
      ? a.sortAt < b.sortAt
        ? -1
        : 1
      : a.row.event.id < b.row.event.id
        ? -1
        : a.row.event.id > b.row.event.id
          ? 1
          : 0
  );

  const filtered = after
    ? matching.filter((m) => m.sortAt > after!.sortAt || (m.sortAt === after!.sortAt && m.row.event.id > after!.id))
    : matching;
  const limit = pageRes.page.limit;
  const hasMore = filtered.length > limit;
  const pageItems = hasMore ? filtered.slice(0, limit) : filtered;
  const data = pageItems.map((m) => ctx.store.calendar.toEventResponse(ctx.store, m.row.event, callerTz, m.row));
  const last = pageItems[pageItems.length - 1];
  const nextCursor = hasMore && last ? encodeEventCursor(last.sortAt, last.row.event.id) : null;

  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}
