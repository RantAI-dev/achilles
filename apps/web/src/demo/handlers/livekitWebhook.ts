import { charLength, errorResponse, noContentResponse, parseUuid } from '../http';
import { syncRunningSession } from '../meetingSessions';
import { verifyLiveKitWebhook } from '../meetingsJwt';
import type { RequestContext } from './auth';

const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
const MAX_EVENT_ID_CHARS = 200;
const MAX_SID_CHARS = 128;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

interface LiveKitWebhookEvent {
  id?: unknown;
  event?: unknown;
  room?: { name?: unknown } | null;
  participant?: { identity?: unknown; sid?: unknown } | null;
}

function hasWebhookContentType(headersInit: HeadersInit | undefined): boolean {
  const raw = new Headers(headersInit).get('content-type');
  if (!raw) return false;
  const mime = raw.split(';')[0].trim().toLowerCase();
  return mime === 'application/webhook+json' || mime === 'application/json';
}

function nonEmptyString(val: unknown): string | null {
  return typeof val === 'string' && val.length > 0 ? val : null;
}

function parseParticipantIdentityAndSid(
  evt: LiveKitWebhookEvent
): { participantId: string; sid: string } | null {
  const p = evt.participant;
  if (!p || typeof p !== 'object') return null;
  const participantId = typeof p.identity === 'string' ? parseUuid(p.identity) : null;
  if (!participantId) return null;
  const sid = nonEmptyString(p.sid);
  if (!sid || charLength(sid) > MAX_SID_CHARS) return null;
  return { participantId, sid };
}

export async function handleLiveKitWebhook(ctx: RequestContext): Promise<Response> {
  if (!hasWebhookContentType(ctx.init.headers)) {
    return errorResponse('unsupported_media_type', ctx.requestId);
  }

  let bodyBytes: Uint8Array;
  const rawBody = ctx.init.body;
  if (rawBody === undefined || rawBody === null) {
    bodyBytes = new Uint8Array(0);
  } else if (typeof rawBody === 'string') {
    bodyBytes = utf8Encoder.encode(rawBody);
  } else if (rawBody instanceof Uint8Array) {
    bodyBytes = rawBody;
  } else if (rawBody instanceof ArrayBuffer) {
    bodyBytes = new Uint8Array(rawBody);
  } else {
    bodyBytes = utf8Encoder.encode(String(rawBody));
  }

  if (bodyBytes.byteLength > MAX_WEBHOOK_BODY_BYTES) {
    return errorResponse('payload_too_large', ctx.requestId);
  }

  const authHeader = new Headers(ctx.init.headers).get('authorization') ?? '';
  const nowSecs = Math.floor(Date.now() / 1000);
  const verified = await verifyLiveKitWebhook(authHeader, bodyBytes, nowSecs);
  if (!verified) {
    return errorResponse('unauthenticated', ctx.requestId);
  }

  let evt: LiveKitWebhookEvent;
  try {
    const parsed: unknown = JSON.parse(utf8Decoder.decode(bodyBytes));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return errorResponse('invalid_request', ctx.requestId, {
        message: 'The webhook payload is not valid.',
      });
    }
    evt = parsed as LiveKitWebhookEvent;
  } catch {
    return errorResponse('invalid_request', ctx.requestId, {
      message: 'The webhook payload is not valid.',
    });
  }

  const eventId = nonEmptyString(evt.id);
  const eventType = nonEmptyString(evt.event);
  if (!eventId || charLength(eventId) > MAX_EVENT_ID_CHARS || !eventType) {
    return errorResponse('invalid_request', ctx.requestId, {
      message: 'The webhook payload is not valid.',
    });
  }

  const nowMs = ctx.store.meetings.nowMs();
  if (!ctx.store.meetings.recordWebhookEvent(eventId, nowMs)) {
    return noContentResponse(ctx.requestId);
  }

  const roomName = evt.room && typeof evt.room === 'object' ? nonEmptyString(evt.room.name) : null;
  if (!roomName) {
    return noContentResponse(ctx.requestId);
  }

  const meeting = ctx.store.meetings.findByRoomName(roomName);
  if (!meeting) {
    return noContentResponse(ctx.requestId);
  }

  const nowIso = new Date(nowMs).toISOString();

  if (eventType === 'participant_joined') {
    const info = parseParticipantIdentityAndSid(evt);
    if (!info || meeting.status !== 'live') {
      return noContentResponse(ctx.requestId);
    }
    const participant = ctx.store.meetings.findParticipantById(meeting, info.participantId);
    if (!participant || participant.admissionState !== 'admitted') {
      return noContentResponse(ctx.requestId);
    }
    const user = ctx.store.users.get(participant.userId);
    const membership = ctx.store.findMembership(participant.orgId, participant.userId);
    if (!user || !membership || user.status !== 'active' || membership.deactivatedAt !== null) {
      return noContentResponse(ctx.requestId);
    }
    participant.livekitSid = info.sid;
    participant.connectedAtMs = nowMs;
    meeting.emptySinceMs = null;
    meeting.reapEpoch += 1;
    meeting.updatedAt = nowIso;
    syncRunningSession(meeting);
  } else if (eventType === 'participant_left') {
    const info = parseParticipantIdentityAndSid(evt);
    if (!info) {
      return noContentResponse(ctx.requestId);
    }
    const participant = ctx.store.meetings.findParticipantById(meeting, info.participantId);
    if (!participant || participant.livekitSid !== info.sid) {
      return noContentResponse(ctx.requestId);
    }
    participant.livekitSid = null;
    participant.connectedAtMs = null;
    meeting.updatedAt = nowIso;
    if (!ctx.store.meetings.anyConnected(meeting) && meeting.status === 'live') {
      meeting.emptySinceMs = nowMs;
      meeting.reapEpoch += 1;
    }
    syncRunningSession(meeting);
  } else if (eventType === 'room_finished') {
    if (meeting.status !== 'live') {
      return noContentResponse(ctx.requestId);
    }
    for (const p of meeting.participants) {
      p.livekitSid = null;
      p.connectedAtMs = null;
    }
    meeting.emptySinceMs = meeting.emptySinceMs ?? nowMs;
    meeting.reapEpoch += 1;
    meeting.updatedAt = nowIso;
    syncRunningSession(meeting);
  }

  return noContentResponse(ctx.requestId);
}
