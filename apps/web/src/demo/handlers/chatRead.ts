import { unreadCountFor } from '../chatHistoryVisibility';
import { onDemoConversationRead } from '../chatNotificationSource';
import { errorResponse, fieldError, jsonResponse, parseUuid } from '../http';
import { type RequestContext, resolveCaller } from './auth';
import { publishReadEvents } from './chatEvents';
import {
  checkBodyLimit,
  isPlainObject,
  MAX_CHAT_BODY_BYTES,
  parseChatJsonBody,
  requireConversationMember,
} from './chatShared';

const WHOLE_INT_RE = /^[+-]?\d+$/;
const LAST_READ_SEQ_TOKEN_RE = /"lastReadSeq"\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/;

export async function handleMarkRead(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const tooLarge = checkBodyLimit(ctx.init, MAX_CHAT_BODY_BYTES, ctx.requestId);
  if (tooLarge) return tooLarge;

  const convId = parseUuid(ctx.params.id ?? '');
  if (!convId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Use a valid UUID.')],
    });
  }

  const conv = requireConversationMember(ctx.store, convId, caller.orgId, caller.userId);
  if (!conv) return errorResponse('not_found', ctx.requestId);
  const member = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
  if (!member) return errorResponse('not_found', ctx.requestId);

  const parsed = await parseChatJsonBody(ctx.init, ctx.requestId);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/lastReadSeq', 'invalid', 'Request body must be a JSON object.')],
    });
  }

  for (const key of Object.keys(parsed.value)) {
    if (key !== 'lastReadSeq') {
      return errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError(`/${key}`, 'unknown_field', 'Unknown request field.')],
      });
    }
  }

  const rawSeq = parsed.value.lastReadSeq;
  if (typeof rawSeq !== 'number' || !Number.isSafeInteger(rawSeq) || rawSeq < 0) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/lastReadSeq', 'invalid', 'lastReadSeq must be a non-negative integer.')],
    });
  }
  // The server parses the value with serde_json as_i64, so a float token such as 2.0 is a 400
  // even though JS parses it into the same integer; by this point lastReadSeq is the body's only
  // field with a number value, so the first raw token in the text is the field's token.
  const token = LAST_READ_SEQ_TOKEN_RE.exec(typeof ctx.init.body === 'string' ? ctx.init.body : '');
  if (token && !WHOLE_INT_RE.test(token[1])) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/lastReadSeq', 'invalid', 'lastReadSeq must be a non-negative integer.')],
    });
  }

  const target = Math.min(rawSeq, conv.lastSeq);
  const nextSeq = Math.max(member.lastReadSeq, target);
  const advanced = nextSeq > member.lastReadSeq;
  if (advanced) member.lastReadSeq = nextSeq;
  const unreadCount = unreadCountFor(ctx.store, conv, member);
  if (advanced) {
    publishReadEvents(ctx.store, conv, caller.orgId, caller.userId, nextSeq, unreadCount);
    onDemoConversationRead(ctx.store, caller.orgId, caller.userId, convId, nextSeq);
  }

  return jsonResponse(
    {
      conversationId: convId,
      lastReadSeq: nextSeq,
      unreadCount,
    },
    200,
    ctx.requestId
  );
}
