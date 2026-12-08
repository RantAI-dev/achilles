// RSVP and propose-time routes (docs/calendar-meetings.md "Calendar"). An attendee answers, or proposes a
// new time for, a single event, one occurrence of a series, or a whole series. Scope is the id plus an
// optional instanceStart; the answer lands on the record that scope addresses (calendarAnswers.ts).
import { formatIsoInstant } from '../../lib/rrule/date';
import {
  type AnswerChange,
  sameAnswer,
  writeOccurrenceAnswer,
  writeRecordAnswer,
  writeSeriesAnswer,
} from '../calendarAnswers';
import { notifyProposed, notifyRsvp } from '../calendarNotifications';
import { hasRule, isExceptionRecord } from '../calendarSeriesRows';
import { type CalendarEventRecord, isUserInTeam, parseCalendarPathUuid, requireCalendarCaller } from '../calendarStore';
import { parseRfc3339Instant } from '../calendarTime';
import { collectUnknownFields, errorResponse, type FieldError, fieldError, jsonResponse, readJsonObject } from '../http';
import type { RequestContext } from './auth';
import { isOccurrence } from './calendarEventsSeries';
import { rejectCalendarBody } from './calendarEventsValidate';

/** The RSVP and propose bodies are small; the server refuses anything larger than 16 KiB. */
const ANSWER_BODY_MAX_BYTES = 16 * 1024;
const ANSWERS = new Set(['accepted', 'tentative', 'declined']);
const RSVP_KEYS = new Set(['rsvp', 'instanceStart']);
const PROPOSE_KEYS = new Set(['startAt', 'endAt', 'instanceStart']);
const MAX_PROPOSAL_MS = 10_080 * 60_000;

/** Whether `caller` may see `ev` at all: an attendee, the organizer, or a visible team or room event. */
export function canSeeEvent(
  store: RequestContext['store'],
  caller: { userId: string; orgId: string; role: string },
  ev: CalendarEventRecord,
): boolean {
  if (ev.orgId !== caller.orgId) return false;
  if (ev.organizerId === caller.userId || ev.attendees.some((a) => a.userId === caller.userId)) return true;
  if (caller.role === 'guest') return false;
  if (ev.layer === 'rooms') return true;
  return ev.layer === 'team' && ev.visibility === 'default' && ev.teamId !== null && isUserInTeam(store, caller.orgId, ev.teamId, caller.userId);
}

type Mode = 'series' | 'occurrence' | 'record';

interface AnswerTarget {
  mode: Mode;
  /** The record the answer lands on and notifies from: the master, an exception, or a single event. */
  event: CalendarEventRecord;
  /** The occurrence key: null for a series-wide answer and a single event. */
  key: string | null;
}

function invalid(ctx: RequestContext, errors: FieldError[]): Response {
  return errorResponse('invalid_request', ctx.requestId, { errors });
}

/** The scope an `instanceStart` addresses, after the organizer, access and cancellation checks. */
function resolveTarget(
  ctx: RequestContext,
  caller: { userId: string; orgId: string; role: string },
  root: CalendarEventRecord,
  instanceMs: number | null,
): { ok: true; target: AnswerTarget } | { ok: false; response: Response } {
  const store = ctx.store;
  // Access checks run against the live exception row a master plus instanceStart points at, matching
  // the server (rsvp.rs). A key that is not an occurrence, or a tombstone, keeps the master-based checks.
  let answeredRow = root;
  if (!isExceptionRecord(root) && hasRule(root) && instanceMs !== null && isOccurrence(root, instanceMs)) {
    const exKey = formatIsoInstant(instanceMs);
    const live = [...store.calendar.events.values()].find(
      (e) => e.seriesId === root.id && e.recurrenceInstanceStart === exKey && e.cancelledAt === null,
    );
    if (live) answeredRow = live;
  }
  if (!canSeeEvent(store, caller, answeredRow)) return { ok: false, response: errorResponse('not_found', ctx.requestId) };
  if (answeredRow.organizerId === caller.userId) {
    return { ok: false, response: errorResponse('conflict', ctx.requestId, { message: 'The organizer cannot answer their own event.' }) };
  }
  if (!answeredRow.attendees.some((a) => a.userId === caller.userId)) {
    return { ok: false, response: errorResponse('permission_denied', ctx.requestId, { message: 'You are not invited to this event.' }) };
  }
  if (answeredRow.cancelledAt !== null || root.cancelledAt !== null) {
    return { ok: false, response: errorResponse('conflict', ctx.requestId, { message: 'This event is cancelled.' }) };
  }
  const cancelled = () => errorResponse('conflict', ctx.requestId, { message: 'This event is cancelled.' });
  const badInstance = () => invalid(ctx, [fieldError('/instanceStart', 'invalid', 'instanceStart is only allowed on a recurring series.')]);

  if (isExceptionRecord(root) || !hasRule(root)) {
    if (instanceMs !== null) return { ok: false, response: badInstance() };
    if (root.cancelledAt !== null) return { ok: false, response: cancelled() };
    return { ok: true, target: { mode: 'record', event: root, key: root.recurrenceInstanceStart } };
  }

  if (root.cancelledAt !== null) return { ok: false, response: cancelled() };
  if (instanceMs === null) return { ok: true, target: { mode: 'series', event: root, key: null } };
  if (!isOccurrence(root, instanceMs)) {
    return { ok: false, response: invalid(ctx, [fieldError('/instanceStart', 'not_an_occurrence', 'instanceStart is not an occurrence of this series.')]) };
  }

  const key = formatIsoInstant(instanceMs);
  const exception = [...store.calendar.events.values()].find((e) => e.seriesId === root.id && e.recurrenceInstanceStart === key);
  if (exception) {
    if (exception.cancelledAt !== null) return { ok: false, response: cancelled() };
    return { ok: true, target: { mode: 'record', event: exception, key } };
  }
  return { ok: true, target: { mode: 'occurrence', event: root, key } };
}

function writeFor(ctx: RequestContext, target: AnswerTarget, userId: string, change: AnswerChange) {
  if (target.mode === 'series') return writeSeriesAnswer(ctx.store, target.event, userId, change);
  if (target.mode === 'occurrence') return writeOccurrenceAnswer(ctx.store, target.event, target.key!, userId, change);
  return writeRecordAnswer(target.event, userId, change);
}

function answerBody(
  ctx: RequestContext,
  target: AnswerTarget,
  userId: string,
  answer: { rsvp: string; proposedStartAt: string | null; proposedEndAt: string | null },
): Response {
  return jsonResponse(
    {
      eventId: target.event.id,
      instanceStart: target.mode === 'series' ? null : target.key,
      userId,
      rsvp: answer.rsvp,
      proposedStartAt: answer.proposedStartAt,
      proposedEndAt: answer.proposedEndAt,
    },
    200,
    ctx.requestId,
  );
}

/** Parses `instanceStart`, which is optional. Pushes a field error for a value that is not an instant. */
function parseInstance(obj: Record<string, unknown>, errors: FieldError[]): number | null {
  if (!('instanceStart' in obj) || obj.instanceStart === null) return null;
  const ms = typeof obj.instanceStart === 'string' ? parseRfc3339Instant(obj.instanceStart) : null;
  if (ms === null) {
    errors.push(fieldError('/instanceStart', 'invalid_format', 'Use an RFC 3339 instant.'));
    return null;
  }
  return ms;
}

export async function handleRsvp(ctx: RequestContext): Promise<Response> {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const rejected = rejectCalendarBody(ctx.init, ctx.requestId, ANSWER_BODY_MAX_BYTES);
  if (rejected) return rejected;

  const idRes = parseCalendarPathUuid('eventId', ctx.params.eventId);
  if (!idRes.ok) return invalid(ctx, [idRes.error]);

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) return errorResponse('invalid_request', ctx.requestId, { message: 'Request body must be a JSON object.' });

  const errors = collectUnknownFields(obj, RSVP_KEYS);
  if (!('rsvp' in obj)) errors.push(fieldError('/rsvp', 'required', 'rsvp is required.'));
  else if (typeof obj.rsvp !== 'string' || !ANSWERS.has(obj.rsvp)) {
    errors.push(fieldError('/rsvp', 'invalid', 'Use "accepted", "tentative" or "declined".'));
  }
  const instanceMs = parseInstance(obj, errors);
  if (errors.length > 0) return invalid(ctx, errors);

  const root = ctx.store.calendar.events.get(idRes.id);
  if (!root || root.orgId !== auth.caller.orgId) return errorResponse('not_found', ctx.requestId);

  const resolved = resolveTarget(ctx, auth.caller, root, instanceMs);
  if (!resolved.ok) return resolved.response;
  const { target } = resolved;

  const change = { rsvp: obj.rsvp as AnswerChange['rsvp'] };
  const write = writeFor(ctx, target, auth.caller.userId, change);
  if (!write) return errorResponse('not_found', ctx.requestId);

  if (!sameAnswer(write.before, write.after)) {
    ctx.store.audit(auth.caller.orgId, 'calendar.rsvp_updated', 'calendar_event', target.event.id);
    notifyRsvp(ctx.store, target.event, auth.caller.userId, write.after.rsvp);
  }
  return answerBody(ctx, target, auth.caller.userId, write.after);
}

export async function handlePropose(ctx: RequestContext): Promise<Response> {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const rejected = rejectCalendarBody(ctx.init, ctx.requestId, ANSWER_BODY_MAX_BYTES);
  if (rejected) return rejected;

  const idRes = parseCalendarPathUuid('eventId', ctx.params.eventId);
  if (!idRes.ok) return invalid(ctx, [idRes.error]);

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) return errorResponse('invalid_request', ctx.requestId, { message: 'Request body must be a JSON object.' });

  const errors = collectUnknownFields(obj, PROPOSE_KEYS);
  const parseEnd = (field: '/startAt' | '/endAt'): number | null => {
    const key = field.slice(1);
    if (!(key in obj)) {
      errors.push(fieldError(field, 'required', `${key} is required.`));
      return null;
    }
    if (typeof obj[key] !== 'string') {
      errors.push(fieldError(field, 'invalid_type', `${key} must be a string.`));
      return null;
    }
    const ms = parseRfc3339Instant(obj[key] as string);
    if (ms === null) errors.push(fieldError(field, 'invalid', 'Use an RFC 3339 instant.'));
    return ms;
  };
  const startMs = parseEnd('/startAt');
  const endMs = parseEnd('/endAt');
  if (startMs !== null && endMs !== null) {
    if (endMs <= startMs) errors.push(fieldError('/endAt', 'invalid', 'endAt must be after startAt.'));
    else if (endMs - startMs > MAX_PROPOSAL_MS) errors.push(fieldError('/endAt', 'invalid', 'The proposed time may be at most 7 days long.'));
  }
  const instanceMs = parseInstance(obj, errors);
  if (errors.length > 0 || startMs === null || endMs === null) return invalid(ctx, errors);

  const root = ctx.store.calendar.events.get(idRes.id);
  if (!root || root.orgId !== auth.caller.orgId) return errorResponse('not_found', ctx.requestId);

  const resolved = resolveTarget(ctx, auth.caller, root, instanceMs);
  if (!resolved.ok) return resolved.response;
  const { target } = resolved;

  const change: AnswerChange = {
    proposedStartAt: new Date(startMs).toISOString(),
    proposedEndAt: new Date(endMs).toISOString(),
  };
  const write = writeFor(ctx, target, auth.caller.userId, change);
  if (!write) return errorResponse('not_found', ctx.requestId);

  if (!sameAnswer(write.before, write.after)) {
    ctx.store.audit(auth.caller.orgId, 'calendar.time_proposed', 'calendar_event', target.event.id);
    notifyProposed(ctx.store, target.event, auth.caller.userId);
  }
  return answerBody(ctx, target, auth.caller.userId, write.after);
}
