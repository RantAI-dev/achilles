import type { components } from '../../api/schema.gen';
import {
  charLength,
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  parseRawQuery,
  parseUuid,
  readJsonObject,
  rejectBody,
  trimWhitespace,
} from '../http';
import { meetingScheduleFields, seriesEnded } from '../seriesEnded';
import type { DemoStore } from '../store';
import { syncRunningSession } from '../meetingSessions';
import { derivedEndReason, publishMeetingRosterChangedToAll, publishMeetingStatusChanged } from '../meetingStatusEvents';
import { DEMO_LIVEKIT_URL, signJoinToken } from '../meetingsJwt';
import type {
  MeetingDetailResponse,
  MeetingKind,
  MeetingParticipantRecord,
  MeetingRecord,
  MeetingResponse,
} from '../meetingsStore';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { extDmPairError } from './calls';
import { requireConversationMember } from './chatShared';
import { randomUuid } from '../../lib/randomUuid';
import { isSecureContextError, SECURE_CONTEXT_MESSAGE } from '../../lib/subtleCrypto';

type JoinMeetingResponse = components['schemas']['JoinMeetingResponseSchema'];
type MeetingPageResponse = components['schemas']['MeetingPageResponse'];

const MAX_TITLE_CHARS = 200;
const MAX_INVITED_PARTICIPANTS = 99;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const CREATE_KEYS = new Set(['kind', 'title', 'participantIds', 'isLobbyEnabled']);
const EMPTY_KEYS = new Set<string>();
const WHOLE_INT_RE = /^[+-]?\d+$/;

export function toMeetingResponse(m: MeetingRecord, store: DemoStore, callerUserId: string): MeetingResponse {
  const { scheduleState, expiresAt } = meetingScheduleFields(
    store.calendar.events,
    m,
    store.meetings.nowMs(),
  );
  return {
    id: m.id,
    kind: m.kind,
    status: m.status,
    title: m.title,
    hostId: m.hostId,
    calendarEventId: m.calendarEventId,
    conversationId: m.conversationId,
    isLobbyEnabled: m.isLobbyEnabled,
    isLocked: m.isLocked,
    isChatEnabled: m.isChatEnabled,
    startedAt: m.startedAtMs !== null ? new Date(m.startedAtMs).toISOString() : null,
    endedAt: m.endedAt,
    endReason: derivedEndReason(m),
    scheduleState,
    expiresAt,
    activeRecording: store.meetings.activeRecordingForMeeting(m.id, callerUserId),
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}

export function toMeetingDetailResponse(
  m: MeetingRecord,
  store: DemoStore,
  callerUserId: string
): MeetingDetailResponse {
  const sorted = [...m.participants].sort((a, b) => {
    if (a.role === 'host' && b.role !== 'host') return -1;
    if (a.role !== 'host' && b.role === 'host') return 1;
    return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
  });
  return {
    ...toMeetingResponse(m, store, callerUserId),
    holdDevicesAfterReconnect: true,
    participants: sorted.map((p) => ({
      participantId: p.id,
      userId: p.userId,
      role: p.role,
      admissionState: p.admissionState,
      isConnected: p.connectedAtMs !== null,
    })),
  };
}

/**
 * Mirrors Axum's `parse_empty_or_unit`: an absent or empty body is accepted without checking
 * `Content-Type`; any non-empty body must be JSON representing `{}` with no unknown fields.
 */
export async function parseEmptyOrUnitBody(
  init: RequestInit,
  requestId: string
): Promise<{ ok: true } | { ok: false; response: Response }> {
  const rawBody = init.body;
  if (rawBody === undefined || rawBody === null) return { ok: true };
  if (typeof rawBody === 'string' && rawBody.length === 0) return { ok: true };

  const rejected = rejectBody(init, requestId);
  if (rejected) return { ok: false, response: rejected };

  const body = await readJsonObject(init.body);
  if (!body) {
    return { ok: false, response: errorResponse('invalid_request', requestId) };
  }
  const unknown = collectUnknownFields(body, EMPTY_KEYS);
  if (unknown.length > 0) {
    return { ok: false, response: errorResponse('invalid_request', requestId, { errors: unknown }) };
  }
  return { ok: true };
}

/** A call's meeting stays readable only to current members of its conversation, as on the server. */
function canSeeCallMeeting(ctx: RequestContext, caller: CallerContext, meeting: MeetingRecord): boolean {
  if (meeting.kind !== 'call') return true;
  if (!meeting.conversationId) return false;
  return requireConversationMember(ctx.store, meeting.conversationId, caller.orgId, caller.userId) !== null;
}

/**
 * A meeting is in the caller's reach when their org owns it, or when it is a cross-org call (no org).
 * The caller's row is the one in their own org, so a person of the other org never matches it.
 */
function callerParticipant(
  ctx: RequestContext,
  caller: CallerContext,
  meeting: MeetingRecord
): MeetingParticipantRecord | undefined {
  const reachable = meeting.orgId === caller.orgId || (meeting.orgId === null && meeting.kind === 'call');
  if (!reachable) return undefined;
  return ctx.store.meetings.findParticipantOf(meeting, caller.orgId, caller.userId);
}

export function requireMeetingForParticipant(
  ctx: RequestContext,
  caller: CallerContext,
  rawId: string,
  // The server's host routes check only the participant row, not conversation membership.
  { callMembership = true }: { callMembership?: boolean } = {}
): { ok: true; meeting: MeetingRecord; participant: MeetingParticipantRecord } | { ok: false; response: Response } {
  const id = parseUuid(rawId);
  if (!id) {
    return {
      ok: false,
      response: errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('id', 'invalid_format', 'Use a valid UUID.')],
      }),
    };
  }
  const meeting = ctx.store.meetings.meetings.get(id);
  if (!meeting) {
    return { ok: false, response: errorResponse('not_found', ctx.requestId) };
  }
  const participant = callerParticipant(ctx, caller, meeting);
  if (!participant || (callMembership && !canSeeCallMeeting(ctx, caller, meeting))) {
    return { ok: false, response: errorResponse('not_found', ctx.requestId) };
  }
  return { ok: true, meeting, participant };
}

export function requireHostParticipant(
  ctx: RequestContext,
  caller: CallerContext,
  rawId: string
): { ok: true; meeting: MeetingRecord } | { ok: false; response: Response } {
  const found = requireMeetingForParticipant(ctx, caller, rawId, { callMembership: false });
  if (!found.ok) return found;
  if (found.participant.role !== 'host') {
    return { ok: false, response: errorResponse('permission_denied', ctx.requestId) };
  }
  return { ok: true, meeting: found.meeting };
}

export async function handleCreateMeeting(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  if (caller.role === 'guest') {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const body = await readJsonObject(ctx.init.body);
  if (!body) {
    return errorResponse('invalid_request', ctx.requestId);
  }
  const unknown = collectUnknownFields(body, CREATE_KEYS);
  if (unknown.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: unknown });
  }

  const errors: FieldError[] = [];
  let kind: MeetingKind | null = null;
  if (body.kind === 'instant' || body.kind === 'scheduled') {
    kind = body.kind;
  } else {
    errors.push(fieldError('/kind', 'invalid', 'Kind must be "instant" or "scheduled".'));
  }

  let title = '';
  if (typeof body.title === 'string') {
    title = trimWhitespace(body.title);
    if (title.length === 0 || charLength(title) > MAX_TITLE_CHARS) {
      errors.push(fieldError('/title', 'invalid', 'Title must be between 1 and 200 characters.'));
    }
  } else {
    errors.push(fieldError('/title', 'invalid_type', 'Title must be a string.'));
  }

  let isLobbyEnabled = false;
  if ('isLobbyEnabled' in body) {
    if (body.isLobbyEnabled === null) {
      errors.push(fieldError('/isLobbyEnabled', 'null_not_allowed', 'isLobbyEnabled must be a boolean.'));
    } else if (typeof body.isLobbyEnabled === 'boolean') {
      isLobbyEnabled = body.isLobbyEnabled;
    } else {
      errors.push(fieldError('/isLobbyEnabled', 'invalid_type', 'isLobbyEnabled must be a boolean.'));
    }
  }

  const invitedUserIds: string[] = [];
  if (!Array.isArray(body.participantIds)) {
    errors.push(fieldError('/participantIds', 'invalid_type', 'participantIds must be an array.'));
  } else {
    if (body.participantIds.length > MAX_INVITED_PARTICIPANTS) {
      errors.push(fieldError('/participantIds', 'too_many_items', 'At most 99 participants may be invited.'));
    }
    const seen = new Set<string>();
    for (let i = 0; i < body.participantIds.length; i += 1) {
      const raw = body.participantIds[i];
      const ptr = `/participantIds/${i}`;
      const uid = typeof raw === 'string' ? parseUuid(raw) : null;
      if (!uid) {
        errors.push(fieldError(ptr, 'invalid_uuid', 'Must be a valid UUID.'));
        continue;
      }
      if (uid === caller.userId) {
        errors.push(fieldError(ptr, 'invalid', 'Cannot invite yourself to a meeting.'));
        continue;
      }
      if (seen.has(uid)) {
        errors.push(fieldError(ptr, 'duplicate', 'Duplicate participant id.'));
        continue;
      }
      seen.add(uid);
      const user = ctx.store.users.get(uid);
      const membership = ctx.store.findMembership(caller.orgId, uid);
      if (!user || !membership || user.status !== 'active' || membership.deactivatedAt !== null) {
        errors.push(fieldError(ptr, 'not_found', 'User is not an active member of this organization.'));
        continue;
      }
      invitedUserIds.push(uid);
    }
  }

  if (errors.length > 0 || !kind) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const id = randomUuid();
  const now = ctx.store.meetings.nowIso();
  const participants: MeetingParticipantRecord[] = [
    {
      id: randomUuid(),
      orgId: caller.orgId,
      userId: caller.userId,
      role: 'host',
      admissionState: 'admitted',
      livekitSid: null,
      connectedAtMs: null,
      sessions: new Map(),
    },
    ...invitedUserIds.map((uid) => ({
      id: randomUuid(),
      orgId: caller.orgId,
      userId: uid,
      role: 'participant' as const,
      admissionState: isLobbyEnabled ? ('pending' as const) : ('admitted' as const),
      livekitSid: null,
      connectedAtMs: null,
      sessions: new Map(),
    })),
  ];

  const meeting: MeetingRecord = {
    id,
    orgId: caller.orgId,
    hostOrgId: caller.orgId,
    kind,
    status: 'idle',
    title,
    hostId: caller.userId,
    calendarEventId: null,
    conversationId: null,
    isLobbyEnabled,
    isLocked: false,
    isChatEnabled: true,
    livekitRoomName: `m_${id}`,
    reapEpoch: 0,
    sessionNumber: 0,
    sessionOpenedAtMs: null,
    startedAtMs: null,
    emptySinceMs: null,
    cancelledAtMs: null,
    endedAt: null,
    endReason: null,
    createdAt: now,
    createdOrder: ctx.store.meetings.nextOrder(),
    updatedAt: now,
    participants,
  };
  ctx.store.meetings.meetings.set(id, meeting);
  syncRunningSession(meeting);
  publishMeetingStatusChanged(ctx.store, meeting);

  return jsonResponse(toMeetingDetailResponse(meeting, ctx.store, caller.userId), 201, ctx.requestId);
}

interface MeetingCursor {
  v: 1;
  order: number;
  id: string;
}

function encodeMeetingCursor(cursor: MeetingCursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeMeetingCursor(raw: string): MeetingCursor | null {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  const padLen = (4 - (raw.length % 4)) % 4;
  if (padLen === 3) return null;
  try {
    const binary = atob(raw.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<MeetingCursor>;
    if (
      parsed.v !== 1 ||
      typeof parsed.order !== 'number' ||
      !Number.isInteger(parsed.order) ||
      typeof parsed.id !== 'string' ||
      !parseUuid(parsed.id)
    ) {
      return null;
    }
    return { v: 1, order: parsed.order, id: parsed.id };
  } catch {
    return null;
  }
}

export async function handleListMeetings(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const query = parseRawQuery(ctx.rawQuery);
  const errors: FieldError[] = [];
  let limit = DEFAULT_LIST_LIMIT;
  const rawLimit = query.values.get('limit');
  if (query.invalidKeys.has('limit')) {
    errors.push(fieldError('limit', 'out_of_range', 'Limit must be a positive integer.'));
  } else if (rawLimit !== undefined) {
    const trimmed = trimWhitespace(rawLimit);
    if (!WHOLE_INT_RE.test(trimmed)) {
      errors.push(fieldError('limit', 'out_of_range', 'Limit must be a positive integer.'));
    } else {
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        errors.push(fieldError('limit', 'out_of_range', 'Limit must be a positive integer.'));
      } else {
        limit = Math.min(parsed, MAX_LIST_LIMIT);
      }
    }
  }

  let cursor: MeetingCursor | null = null;
  const rawCursor = query.values.get('cursor');
  if (query.invalidKeys.has('cursor')) {
    errors.push(fieldError('cursor', 'invalid', 'Cursor is malformed or expired.'));
  } else if (rawCursor !== undefined) {
    cursor = decodeMeetingCursor(rawCursor);
    if (!cursor) {
      errors.push(fieldError('cursor', 'invalid', 'Cursor is malformed or expired.'));
    }
  }

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const matching = [...ctx.store.meetings.meetings.values()]
    .filter(
      (m) => callerParticipant(ctx, caller, m) !== undefined && canSeeCallMeeting(ctx, caller, m)
    )
    .sort((a, b) => b.createdOrder - a.createdOrder);

  const afterCursor = cursor
    ? matching.filter((m) => m.createdOrder < cursor.order)
    : matching;

  const hasMore = afterCursor.length > limit;
  const slice = afterCursor.slice(0, limit);
  const last = slice[slice.length - 1];
  const nextCursor = hasMore && last ? encodeMeetingCursor({ v: 1, order: last.createdOrder, id: last.id }) : null;

  const body: MeetingPageResponse = {
    data: slice.map((m) => toMeetingResponse(m, ctx.store, caller.userId)),
    nextCursor,
  };
  return jsonResponse(body, 200, ctx.requestId);
}

export async function handleGetMeeting(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const found = requireMeetingForParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  return jsonResponse(toMeetingDetailResponse(found.meeting, ctx.store, auth.caller.userId), 200, ctx.requestId);
}

export async function handleJoinMeeting(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const bodyCheck = await parseEmptyOrUnitBody(ctx.init, ctx.requestId);
  if (!bodyCheck.ok) return bodyCheck.response;

  const found = requireMeetingForParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting, participant } = found;
  const isHost = participant.role === 'host';
  const pairError = meeting.conversationId ? extDmPairError(ctx.store, auth.caller, meeting.conversationId) : null;
  if (pairError) return errorResponse(pairError, ctx.requestId);

  if (meeting.status === 'ended') {
    return errorResponse('meeting_ended', ctx.requestId);
  }
  if (
    meeting.kind === 'scheduled' &&
    meeting.calendarEventId !== null &&
    meeting.status === 'idle' &&
    (meeting.cancelledAtMs !== null ||
      seriesEnded(ctx.store.calendar.events, meeting.orgId, meeting.calendarEventId, ctx.store.meetings.nowMs()))
  ) {
    // The server asks the calendar once whether the series ended and uses the answer only for an
    // idle meeting: a live meeting is never refused for calendar reasons, and one cancelled
    // occurrence never ends the series.
    return errorResponse('meeting_ended', ctx.requestId);
  }
  if (meeting.isLocked && !isHost) {
    return errorResponse('meeting_locked', ctx.requestId);
  }

  const nowMs = ctx.store.meetings.nowMs();
  const nowIso = new Date(nowMs).toISOString();

  if (meeting.isLobbyEnabled && !isHost && participant.admissionState === 'pending') {
    participant.admissionState = 'waiting';
    meeting.updatedAt = nowIso;
    syncRunningSession(meeting);
    publishMeetingRosterChangedToAll(ctx.store, meeting);
    return errorResponse('meeting_not_admitted', ctx.requestId);
  }

  if (!isHost || meeting.kind === 'call') {
    if (participant.admissionState === 'rejected') {
      return errorResponse('meeting_rejected', ctx.requestId);
    }
    if (participant.admissionState !== 'admitted') {
      return errorResponse('meeting_not_admitted', ctx.requestId);
    }
  }

  const nowSecs = Math.floor(Date.now() / 1000);
  // A cross-org call's LiveKit metadata names no org: the room shows it to everyone in it.
  const metadata = JSON.stringify(
    meeting.orgId === null
      ? { meetingId: meeting.id, userId: auth.caller.userId }
      : { meetingId: meeting.id, userId: auth.caller.userId, orgId: auth.caller.orgId }
  );
  // Mint before any state change, so a failed mint (no secure context) leaves the meeting untouched.
  let signed: Awaited<ReturnType<typeof signJoinToken>>;
  try {
    signed = await signJoinToken(
      meeting.livekitRoomName,
      {
        identity: participant.id,
        name: auth.caller.user.displayName,
        metadata,
      },
      nowSecs
    );
  } catch (err) {
    // Without a secure context the browser exposes no Web Crypto, so the token cannot be signed.
    if (isSecureContextError(err)) {
      // invalid_request because no client branches on this; the message is the fix (docs/conventions.md).
      return errorResponse('invalid_request', ctx.requestId, { message: SECURE_CONTEXT_MESSAGE });
    }
    throw err;
  }

  if (meeting.status === 'idle') {
    meeting.status = 'live';
    meeting.startedAtMs = nowMs;
    meeting.emptySinceMs = nowMs;
    meeting.reapEpoch += 1;
    meeting.updatedAt = nowIso;
    syncRunningSession(meeting);
    publishMeetingStatusChanged(ctx.store, meeting);
  } else if (meeting.status === 'live' && !ctx.store.meetings.anyConnected(meeting)) {
    meeting.emptySinceMs = nowMs;
    meeting.reapEpoch += 1;
    meeting.updatedAt = nowIso;
  }

  const response: JoinMeetingResponse = {
    token: signed.token,
    serverUrl: DEMO_LIVEKIT_URL,
    roomName: meeting.livekitRoomName,
    identity: participant.id,
    expiresAt: new Date(signed.expiresAtSecs * 1000).toISOString(),
    activeRecording: ctx.store.meetings.activeRecordingForMeeting(meeting.id, auth.caller.userId),
    holdDevicesAfterReconnect: true,
  };
  return jsonResponse(response, 200, ctx.requestId);
}
