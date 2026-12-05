import type { ConversationRecord, MessageRecord } from '../chatStore';
import { unwritableRefusal } from './chatArchive';
import { findVisibleMessage, visibleMessages } from '../chatHistoryVisibility';
import { messageForReader } from '../chatQuotes';
import {
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  parseRawQuery,
  parseUuid,
} from '../http';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { publishMessageUpdated } from './chatEvents';
import {
  decodeJsonCursor,
  encodeJsonCursor,
  isExtDmSendAllowed,
  NIL_UUID,
  parseChatLimit,
  requireConversationMember,
} from './chatShared';

const MAX_PIN_LIMIT = 100;
const PIN_CURSOR_KEYS = new Set(['v', 'cid', 'at', 'order', 'id']);

interface PinCursor {
  v: 1;
  cid: string;
  at: string;
  order: number;
  id: string;
}

function parsePinCursor(raw: string, conversationId: string): PinCursor | null {
  const obj = decodeJsonCursor(raw);
  if (!obj) return null;
  for (const k of Object.keys(obj)) {
    if (!PIN_CURSOR_KEYS.has(k)) return null;
  }
  if (obj.v !== 1) return null;
  if (typeof obj.cid !== 'string' || parseUuid(obj.cid) !== conversationId) return null;
  if (typeof obj.at !== 'string' || obj.at.length === 0) return null;
  if (typeof obj.order !== 'number' || !Number.isSafeInteger(obj.order) || obj.order < 0) return null;
  if (typeof obj.id !== 'string') return null;
  const id = parseUuid(obj.id);
  if (!id || id === NIL_UUID) return null;
  return { v: 1, cid: conversationId, at: obj.at, order: obj.order, id };
}

function validatePinMutation(ctx: RequestContext):
  | { ok: true; caller: CallerContext; conv: ConversationRecord; msg: MessageRecord }
  | { ok: false; response: Response } {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return { ok: false, response: auth.response };
  const { caller } = auth;

  const convId = parseUuid(ctx.params.id ?? '');
  if (!convId) {
    return {
      ok: false,
      response: errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('id', 'invalid_format', 'Use a valid UUID.')],
      }),
    };
  }

  const conv = requireConversationMember(ctx.store, convId, caller.orgId, caller.userId);
  if (!conv) return { ok: false, response: errorResponse('not_found', ctx.requestId) };

  const messageId = parseUuid(ctx.params.messageId ?? '');
  if (!messageId) {
    return {
      ok: false,
      response: errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('messageId', 'invalid_format', 'Use a valid UUID.')],
      }),
    };
  }

  const msg = findVisibleMessage(ctx.store, conv, ctx.store.chat.findMember(conv, caller.orgId, caller.userId), messageId);
  if (!msg) return { ok: false, response: errorResponse('not_found', ctx.requestId) };

  if (caller.role === 'guest') {
    return { ok: false, response: errorResponse('permission_denied', ctx.requestId) };
  }
  if (conv.kind === 'ext_dm' && !isExtDmSendAllowed(ctx.store, conv, caller.orgId, caller.userId)) {
    return { ok: false, response: errorResponse('permission_denied', ctx.requestId) };
  }
  const unwritable = unwritableRefusal(ctx, conv);
  if (unwritable) return { ok: false, response: unwritable };
  if (msg.kind === 'system') {
    return {
      ok: false,
      response: errorResponse('conflict', ctx.requestId, {
        message: 'System messages cannot be pinned.',
      }),
    };
  }

  return { ok: true, caller, conv, msg };
}

export function handlePinMessage(ctx: RequestContext): Response {
  const checked = validatePinMutation(ctx);
  if (!checked.ok) return checked.response;
  const { caller, conv, msg } = checked;

  const list = ctx.store.chat.messagesByConversation.get(conv.id) ?? [];
  const res = ctx.store.chat.extras.pinMessage(
    list,
    msg,
    caller.userId,
    ctx.store.nowIso(),
    ctx.store.chat.nextOrder()
  );
  if (res === 'reply') {
    return errorResponse('conflict', ctx.requestId, { message: 'Thread replies cannot be pinned.' });
  }
  if (res === 'limit') {
    return errorResponse('conflict', ctx.requestId, {
      message: 'Conversations may have at most 100 pinned messages.',
    });
  }

  const wireMsg = messageForReader(ctx.store, conv, ctx.store.chat.findMember(conv, caller.orgId, caller.userId), msg);
  if (res === 'pinned') {
    ctx.store.audit(caller.orgId, 'message.pinned', 'message', msg.id);
    publishMessageUpdated(ctx.store, conv, wireMsg);
  }
  return jsonResponse(wireMsg, 200, ctx.requestId);
}

export function handleUnpinMessage(ctx: RequestContext): Response {
  const checked = validatePinMutation(ctx);
  if (!checked.ok) return checked.response;
  const { caller, conv, msg } = checked;

  const res = ctx.store.chat.extras.unpinMessage(msg);
  const wireMsg = messageForReader(ctx.store, conv, ctx.store.chat.findMember(conv, caller.orgId, caller.userId), msg);
  if (res === 'unpinned') {
    ctx.store.audit(caller.orgId, 'message.unpinned', 'message', msg.id);
    publishMessageUpdated(ctx.store, conv, wireMsg);
  }
  return jsonResponse(wireMsg, 200, ctx.requestId);
}

export function handleListPins(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const convId = parseUuid(ctx.params.id ?? '');
  if (!convId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Use a valid UUID.')],
    });
  }

  const conv = requireConversationMember(ctx.store, convId, auth.caller.orgId, auth.caller.userId);
  if (!conv) return errorResponse('not_found', ctx.requestId);

  const query = parseRawQuery(ctx.rawQuery);
  const errors: FieldError[] = [];
  const limit = parseChatLimit(query, MAX_PIN_LIMIT, errors);

  let cursor: PinCursor | null = null;
  if (query.invalidKeys.has('cursor')) {
    errors.push(fieldError('cursor', 'invalid', 'Use a valid cursor for this conversation.'));
  } else if (query.values.has('cursor')) {
    cursor = parsePinCursor(query.values.get('cursor') ?? '', convId);
    if (!cursor) {
      errors.push(fieldError('cursor', 'invalid', 'Use a valid cursor for this conversation.'));
    }
  }

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const extras = ctx.store.chat.extras;
  const viewer = ctx.store.chat.findMember(conv, auth.caller.orgId, auth.caller.userId);
  const allPinned = visibleMessages(ctx.store, conv, viewer).filter(
    (m) => extras.get(m.id).pinnedAt !== null
  );

  allPinned.sort((a, b) => {
    const sa = extras.get(a.id);
    const sb = extras.get(b.id);
    if (sa.pinnedAt !== sb.pinnedAt) {
      return sa.pinnedAt! > sb.pinnedAt! ? -1 : 1;
    }
    if (sa.pinnedOrder !== sb.pinnedOrder) {
      return (sb.pinnedOrder ?? 0) - (sa.pinnedOrder ?? 0);
    }
    return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
  });

  const filtered = cursor
    ? allPinned.filter((m) => {
        const s = extras.get(m.id);
        const at = s.pinnedAt!;
        const order = s.pinnedOrder ?? 0;
        if (at !== cursor.at) return at < cursor.at;
        if (order !== cursor.order) return order < cursor.order;
        return m.id < cursor.id;
      })
    : allPinned;

  const hasMore = filtered.length > limit;
  const pageRows = hasMore ? filtered.slice(0, limit) : filtered;
  const data = pageRows.map((m) => messageForReader(ctx.store, conv, viewer, m));

  let nextCursor: string | null = null;
  if (hasMore && pageRows.length > 0) {
    const last = pageRows[pageRows.length - 1];
    const lastState = extras.get(last.id);
    nextCursor = encodeJsonCursor({
      v: 1,
      cid: convId,
      at: lastState.pinnedAt!,
      order: lastState.pinnedOrder ?? 0,
      id: last.id,
    } satisfies PinCursor);
  }

  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}
