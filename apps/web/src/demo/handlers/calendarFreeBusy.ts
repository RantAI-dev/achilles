import {
  isActiveOrgMember,
  parseCalendarPathUuid,
  requireCalendarCaller,
  sharesTeam,
} from '../calendarStore';
import { MAX_WINDOW_MS, parseRfc3339Instant } from '../calendarTime';
import { rowsOf } from '../calendarSeriesRows';
import { answerForRow } from '../calendarAnswers';
import {
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  parseUuid,
  readJsonObject,
  rejectBody,
} from '../http';
import type { RequestContext } from './auth';

const FREE_BUSY_KEYS = new Set(['userIds', 'fromAt', 'toAt']);
const MAX_FREE_BUSY_USERS = 50;

export async function handleFreeBusy(ctx: RequestContext): Promise<Response> {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;

  const rejected = rejectBody(ctx.init, ctx.requestId);
  if (rejected) return rejected;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'Request body must be a JSON object.' });
  }

  const errors: FieldError[] = collectUnknownFields(obj, FREE_BUSY_KEYS);
  for (const key of ['userIds', 'fromAt', 'toAt'] as const) {
    if (!(key in obj)) {
      errors.push(fieldError(`/${key}`, 'required', `${key} is required.`));
    }
  }

  const userIds: string[] = [];
  if ('userIds' in obj) {
    if (!Array.isArray(obj.userIds)) {
      errors.push(fieldError('/userIds', 'invalid_type', 'userIds must be an array.'));
    } else if (obj.userIds.length === 0 || obj.userIds.length > MAX_FREE_BUSY_USERS) {
      errors.push(fieldError('/userIds', 'invalid', 'Provide 1 to 50 userIds.'));
    } else {
      const seen = new Set<string>();
      for (let i = 0; i < obj.userIds.length; i += 1) {
        const item = obj.userIds[i];
        if (typeof item !== 'string') {
          errors.push(fieldError(`/userIds/${i}`, 'invalid_type', 'User id must be a string.'));
          continue;
        }
        const parsed = parseUuid(item);
        if (!parsed) {
          errors.push(fieldError(`/userIds/${i}`, 'invalid', 'User id must be a UUID.'));
          continue;
        }
        if (!seen.has(parsed)) {
          seen.add(parsed);
          userIds.push(parsed);
        }
      }
    }
  }

  let fromAtMs: number | null = null;
  if ('fromAt' in obj) {
    if (typeof obj.fromAt !== 'string') {
      errors.push(fieldError('/fromAt', 'invalid_type', 'fromAt must be a string.'));
    } else {
      fromAtMs = parseRfc3339Instant(obj.fromAt);
      if (fromAtMs === null) errors.push(fieldError('/fromAt', 'invalid', 'Use an RFC 3339 instant.'));
    }
  }

  let toAtMs: number | null = null;
  if ('toAt' in obj) {
    if (typeof obj.toAt !== 'string') {
      errors.push(fieldError('/toAt', 'invalid_type', 'toAt must be a string.'));
    } else {
      toAtMs = parseRfc3339Instant(obj.toAt);
      if (toAtMs === null) errors.push(fieldError('/toAt', 'invalid', 'Use an RFC 3339 instant.'));
    }
  }

  if (fromAtMs !== null && toAtMs !== null && (toAtMs <= fromAtMs || toAtMs - fromAtMs > MAX_WINDOW_MS)) {
    errors.push(fieldError('/toAt', 'invalid', 'toAt must be after fromAt and within 93 days.'));
  }

  if (errors.length > 0 || fromAtMs === null || toAtMs === null) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const data = userIds.map((uid) => {
    const active = isActiveOrgMember(ctx.store, auth.caller.orgId, uid);
    const visible = active && sharesTeam(ctx.store, auth.caller.orgId, auth.caller.userId, uid);
    if (!visible) {
      return { userId: uid, visibility: 'hidden', busy: [] };
    }

    const displayName = ctx.store.users.get(uid)?.displayName ?? '';
    const targetTz = ctx.store.calendar.resolveProjectionTimeZone(ctx.store, auth.caller.orgId, uid);
    const rows: {
      startAt: string;
      endAt: string;
      showAs: string;
      ownerId: string;
      ownerDisplayName: string;
      startAtMs: number;
      endAtMs: number;
    }[] = [];

    const all = [...ctx.store.calendar.events.values()];
    for (const ev of all) {
      if (ev.orgId !== auth.caller.orgId || ev.cancelledAt !== null) continue;
      if (ev.organizerId !== uid && !ev.attendees.some((a) => a.userId === uid)) continue;
      for (const row of rowsOf(ev, all, targetTz, { fromMs: fromAtMs!, toMs: toAtMs! })) {
        // Each occurrence is busy unless this user declined it: an occurrence answer overrides the series answer.
        const answer = answerForRow(ctx.store, row, uid);
        if (answer === null || answer.rsvp === 'declined') continue;
        if (row.event.showAs === 'free') continue;
        rows.push({
          startAt: row.startAt,
          endAt: row.endAt,
          showAs: row.event.showAs,
          ownerId: uid,
          ownerDisplayName: displayName,
          startAtMs: row.startAtMs,
          endAtMs: row.endAtMs,
        });
      }
    }

    rows.sort((a, b) =>
      a.startAt !== b.startAt
        ? a.startAt < b.startAt
          ? -1
          : 1
        : a.endAt !== b.endAt
          ? a.endAt < b.endAt
            ? -1
            : 1
          : a.showAs < b.showAs
            ? -1
            : a.showAs > b.showAs
              ? 1
              : 0
    );

    return {
      userId: uid,
      visibility: 'busy',
      busy: rows.map(({ startAt, endAt, showAs, ownerId, ownerDisplayName }) => ({
        startAt,
        endAt,
        showAs,
        ownerId,
        ownerDisplayName,
      })),
    };
  });

  return jsonResponse({ data, nextCursor: null }, 200, ctx.requestId);
}

export function handleUserAvailability(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;

  const idRes = parseCalendarPathUuid('userId', ctx.params.userId);
  if (!idRes.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] });
  }

  const targetId = idRes.id;
  const active = isActiveOrgMember(ctx.store, auth.caller.orgId, targetId);
  const visible = active && sharesTeam(ctx.store, auth.caller.orgId, auth.caller.userId, targetId);
  if (!visible) {
    return jsonResponse({ userId: targetId, status: 'unknown' }, 200, ctx.requestId);
  }

  const nowMs = Date.now();
  let hasBusy = false;
  let hasOoo = false;

  const targetTz = ctx.store.calendar.resolveProjectionTimeZone(ctx.store, auth.caller.orgId, targetId);
  const all = [...ctx.store.calendar.events.values()];
  for (const ev of all) {
    if (ev.orgId !== auth.caller.orgId || ev.cancelledAt !== null) continue;
    const isParticipant =
      ev.organizerId === targetId || ev.attendees.some((a) => a.userId === targetId && a.rsvp !== 'declined');
    if (!isParticipant) continue;
    for (const row of rowsOf(ev, all, targetTz, { fromMs: nowMs, toMs: nowMs + 1 })) {
      if (row.event.showAs === 'free') continue;
      if (row.event.showAs === 'ooo' || row.event.kind === 'ooo') {
        hasOoo = true;
        break;
      }
      hasBusy = true;
    }
    if (hasOoo) break;
  }

  // Same order as the server: out of office wins, then a live meeting, then a busy event.
  const inMeeting = !hasOoo && ctx.store.meetings.isInLiveMeeting(auth.caller.orgId, targetId);
  const status = hasOoo ? 'ooo' : inMeeting ? 'in_meeting' : hasBusy ? 'busy' : 'available';
  return jsonResponse({ userId: targetId, status }, 200, ctx.requestId);
}
