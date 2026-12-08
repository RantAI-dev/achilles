// HTTP routes of `/v1/calls*` on the demo transport (crates/achilles-server/src/calls/handlers.rs). The
// order of the rows matters: `/v1/calls/active` must match before `/v1/calls/:id`.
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
import type { CallMediaKind, CallRecord } from '../callsStore';
import { liveCallsFor, toCallResponse } from '../callsView';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { NIL_UUID } from './chatShared';
import { acceptCall, cancelCall, declineCall, type CallOutcome, type Failure, leaveCall, startCall, visibleCall } from './calls';
import { parseEmptyOrUnitBody } from './meetings';

type RouteHandler = (ctx: RequestContext) => Response | Promise<Response>;

/** `[pattern, caller, methods]` rows that `transport.ts` turns into routes, as `MEETING_ROUTE_SPECS`. */
export const CALL_ROUTE_SPECS: [string, boolean, Record<string, RouteHandler | [RouteHandler, 'json']>][] = [
  ['/v1/calls', true, { POST: handleStartCall }],
  ['/v1/calls/active', true, { GET: handleListActiveCalls }],
  ['/v1/calls/:id', true, { GET: handleGetCall }],
  ['/v1/calls/:id/accept', true, { POST: handleAcceptCall }],
  ['/v1/calls/:id/decline', true, { POST: handleDeclineCall }],
  ['/v1/calls/:id/cancel', true, { POST: handleCancelCall }],
  ['/v1/calls/:id/leave', true, { POST: handleLeaveCall }],
];

const START_KEYS = new Set(['conversationId', 'mediaKind', 'clientId']);
const ACCEPT_KEYS = new Set(['clientId']);

function invalidCallId(requestId: string): Response {
  return errorResponse('invalid_request', requestId, {
    errors: [fieldError('/id', 'invalid_uuid', 'Must be a valid UUID.')],
  });
}

function failure(outcome: Failure, requestId: string): Response {
  return errorResponse(outcome.code, requestId, outcome.message === undefined ? undefined : { message: outcome.message });
}

function callResponse(call: CallRecord, caller: CallerContext, requestId: string, status = 200): Response {
  return jsonResponse(toCallResponse(call, caller.orgId, caller.userId), status, requestId);
}

function readUuidField(body: Record<string, unknown>, key: string, errors: FieldError[]): string | null {
  const raw = body[key];
  if (typeof raw !== 'string') {
    errors.push(fieldError(`/${key}`, 'invalid_type', `${key} must be a string.`));
    return null;
  }
  const id = parseUuid(raw);
  if (id === null) {
    errors.push(fieldError(`/${key}`, 'invalid_uuid', 'Must be a valid UUID.'));
    return null;
  }
  if (id === NIL_UUID) {
    errors.push(fieldError(`/${key}`, 'invalid_value', `${key} must not be nil.`));
    return null;
  }
  return id;
}

function readMediaKind(body: Record<string, unknown>, errors: FieldError[]): CallMediaKind | null {
  const raw = body.mediaKind;
  if (raw === 'audio' || raw === 'video') return raw;
  errors.push(fieldError('/mediaKind', 'invalid_value', 'mediaKind must be audio or video.'));
  return null;
}

export async function handleStartCall(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  // A guest is refused before the body is read, even a malformed one (the server's order).
  if (auth.caller.role === 'guest') return errorResponse('permission_denied', ctx.requestId);
  const rejected = rejectBody(ctx.init, ctx.requestId);
  if (rejected) return rejected;

  const body = await readJsonObject(ctx.init.body);
  if (!body) return errorResponse('invalid_request', ctx.requestId);
  const errors = collectUnknownFields(body, START_KEYS);
  const conversationId = readUuidField(body, 'conversationId', errors);
  const mediaKind = readMediaKind(body, errors);
  const clientId = readUuidField(body, 'clientId', errors);
  if (errors.length > 0 || conversationId === null || mediaKind === null || clientId === null) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const outcome = startCall(ctx.store, auth.caller, { conversationId, mediaKind, clientId });
  if (!outcome.ok) return failure(outcome, ctx.requestId);
  return callResponse(outcome.call, auth.caller, ctx.requestId, outcome.created ? 201 : 200);
}

export function handleListActiveCalls(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const data = liveCallsFor(ctx.store, auth.caller.orgId, auth.caller.userId).map((call) =>
    toCallResponse(call, auth.caller.orgId, auth.caller.userId)
  );
  return jsonResponse({ data, nextCursor: null }, 200, ctx.requestId);
}

export function handleGetCall(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const callId = parseUuid(ctx.params.id ?? '');
  if (!callId) return invalidCallId(ctx.requestId);
  const found = visibleCall(ctx.store, auth.caller, callId);
  if (!found.ok) return failure(found, ctx.requestId);
  return callResponse(found.call, auth.caller, ctx.requestId);
}

export async function handleAcceptCall(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const callId = parseUuid(ctx.params.id ?? '');
  if (!callId) return invalidCallId(ctx.requestId);
  const rejected = rejectBody(ctx.init, ctx.requestId);
  if (rejected) return rejected;

  const body = await readJsonObject(ctx.init.body);
  if (!body) return errorResponse('invalid_request', ctx.requestId);
  const errors = collectUnknownFields(body, ACCEPT_KEYS);
  const clientId = readUuidField(body, 'clientId', errors);
  if (errors.length > 0 || clientId === null) return errorResponse('invalid_request', ctx.requestId, { errors });

  const outcome = acceptCall(ctx.store, auth.caller, callId, clientId);
  if (!outcome.ok) return failure(outcome, ctx.requestId);
  return callResponse(outcome.call, auth.caller, ctx.requestId);
}

/** Decline, cancel and leave share one shape: an id, an empty body, then the transition. */
async function runEmptyAction(
  ctx: RequestContext,
  transition: (caller: CallerContext, callId: string) => CallOutcome
): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const callId = parseUuid(ctx.params.id ?? '');
  if (!callId) return invalidCallId(ctx.requestId);
  const body = await parseEmptyOrUnitBody(ctx.init, ctx.requestId);
  if (!body.ok) return body.response;

  const outcome = transition(auth.caller, callId);
  if (!outcome.ok) return failure(outcome, ctx.requestId);
  return callResponse(outcome.call, auth.caller, ctx.requestId);
}

export function handleDeclineCall(ctx: RequestContext): Promise<Response> {
  return runEmptyAction(ctx, (caller, callId) => declineCall(ctx.store, caller, callId));
}

export function handleCancelCall(ctx: RequestContext): Promise<Response> {
  return runEmptyAction(ctx, (caller, callId) => cancelCall(ctx.store, caller, callId));
}

export function handleLeaveCall(ctx: RequestContext): Promise<Response> {
  return runEmptyAction(ctx, (caller, callId) => leaveCall(ctx.store, caller, callId));
}
