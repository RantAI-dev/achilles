import { randomUuid } from '../../lib/randomUuid';
import { collectUnknownFields, errorResponse, type FieldError, fieldError, jsonResponse } from '../http';
import { canReadMeetingSession } from '../meetingSessions';
import { publishMeetingMessageCreated } from '../meetingStatusEvents';
import type { MeetingMessageRecord } from '../meetingsStore';
import { type RequestContext, resolveCaller } from './auth';
import { IDEMPOTENCY_KEY_MESSAGE, isValidIdempotencyKey } from './chatIdempotencyKey';
import { paginateMessagesBySeq, parseMessageListQuery, validateMessageBodyField } from './chatMessages';
import { checkBodyLimit, isPlainObject, MAX_CHAT_BODY_BYTES, parseChatJsonBody } from './chatShared';
import { requireMeetingForParticipant } from './meetings';

const MEETING_MESSAGE_KEYS = new Set(['body']);

/** Handles `POST /v1/meetings/{id}/messages` in the contract's exact check order. */
export async function handleSendMeetingMessage(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const tooLarge = checkBodyLimit(ctx.init, MAX_CHAT_BODY_BYTES, ctx.requestId);
  if (tooLarge) return tooLarge;

  const found = requireMeetingForParticipant(ctx, caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting, participant } = found;
  if (meeting.kind === 'call') {
    return errorResponse('conflict', ctx.requestId);
  }

  const parsed = await parseChatJsonBody(ctx.init, ctx.requestId);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'The request body is not valid.' });
  }
  const unknownErrors = collectUnknownFields(parsed.value, MEETING_MESSAGE_KEYS);
  if (unknownErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: unknownErrors });
  }
  if (!('body' in parsed.value) || typeof parsed.value.body !== 'string') {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/body', 'invalid_type', 'body must be a string.')],
    });
  }

  const errors: FieldError[] = [];
  const storedBody = validateMessageBodyField(parsed.value.body, false, errors);
  const rawKey = new Headers(ctx.init.headers).get('idempotency-key');
  let idempotencyKey = '';
  if (rawKey !== null && isValidIdempotencyKey(rawKey)) {
    idempotencyKey = rawKey;
  } else {
    errors.push(fieldError('Idempotency-Key', 'invalid', IDEMPOTENCY_KEY_MESSAGE));
  }
  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  if (participant.admissionState === 'rejected') {
    return errorResponse('meeting_rejected', ctx.requestId);
  }

  const existing = ctx.store.meetings.getMessageIdempotency(meeting.id, caller.userId, idempotencyKey);
  if (existing) {
    if (existing.storedBody !== storedBody) {
      return errorResponse('conflict', ctx.requestId, {
        message: 'Idempotency-Key was already used for a different message.',
      });
    }
    return jsonResponse(existing.message, 201, ctx.requestId);
  }

  if (meeting.status === 'ended') {
    return errorResponse('meeting_ended', ctx.requestId);
  }
  if (meeting.status === 'idle') {
    return errorResponse('meeting_not_live', ctx.requestId);
  }
  if (participant.role !== 'host' && participant.admissionState !== 'admitted') {
    return errorResponse('meeting_not_admitted', ctx.requestId);
  }
  if (participant.role !== 'host' && !meeting.isChatEnabled) {
    return errorResponse('meeting_chat_disabled', ctx.requestId);
  }

  const seq = ctx.store.meetings.nextMessageSeq(meeting.id);
  const message: MeetingMessageRecord = {
    id: randomUuid(),
    meetingId: meeting.id,
    sessionNumber: meeting.sessionNumber,
    seq,
    senderId: caller.userId,
    body: storedBody,
    createdAt: ctx.store.nowIso(),
  };
  ctx.store.meetings.appendMessage(meeting.id, message);
  ctx.store.meetings.setMessageIdempotency(meeting.id, caller.userId, idempotencyKey, {
    storedBody,
    message,
  });
  publishMeetingMessageCreated(ctx.store, meeting, message);

  return jsonResponse(message, 201, ctx.requestId);
}

/** Handles `GET /v1/meetings/{id}/messages`, filtered to sessions the caller may read. */
export function handleListMeetingMessages(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const found = requireMeetingForParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting, participant } = found;
  if (meeting.kind === 'call') {
    return errorResponse('conflict', ctx.requestId);
  }

  const parsed = parseMessageListQuery(ctx.rawQuery, meeting.id);
  if (!parsed.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: parsed.errors });
  }

  const all = ctx.store.meetings.messagesByMeeting.get(meeting.id) ?? [];
  const readable = all.filter((m) =>
    canReadMeetingSession(ctx.store, meeting, participant, m.sessionNumber)
  );
  const page = paginateMessagesBySeq(readable, meeting.id, parsed.page);
  return jsonResponse({ data: page.rows, nextCursor: page.nextCursor }, 200, ctx.requestId);
}
