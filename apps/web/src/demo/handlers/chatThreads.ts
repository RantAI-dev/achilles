import type { MessageRecord } from '../chatStore';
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
import { type RequestContext, resolveCaller } from './auth';
import { parseNonNegQueryInt } from './chatMessages';
import {
  decodeJsonCursor,
  encodeJsonCursor,
  NIL_UUID,
  parseChatLimit,
  requireConversationMember,
} from './chatShared';

const MAX_REPLY_LIMIT = 100;
const REPLY_CURSOR_KEYS = new Set(['v', 'cid', 'rid', 'dir', 'seq']);

interface ReplyCursor {
  v: 1;
  cid: string;
  rid: string;
  dir: 'forward' | 'backward';
  seq: number;
}

function parseReplyCursor(raw: string, conversationId: string, rootId: string): ReplyCursor | null {
  const obj = decodeJsonCursor(raw);
  if (!obj) return null;
  for (const k of Object.keys(obj)) {
    if (!REPLY_CURSOR_KEYS.has(k)) return null;
  }
  if (obj.v !== 1) return null;
  if (typeof obj.cid !== 'string' || parseUuid(obj.cid) !== conversationId) return null;
  if (typeof obj.rid !== 'string' || parseUuid(obj.rid) !== rootId) return null;
  if (obj.dir !== 'forward' && obj.dir !== 'backward') return null;
  if (typeof obj.seq !== 'number' || !Number.isSafeInteger(obj.seq) || obj.seq < 0) return null;
  return { v: 1, cid: conversationId, rid: rootId, dir: obj.dir, seq: obj.seq };
}

export function handleGetMessage(ctx: RequestContext): Response {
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

  const messageId = parseUuid(ctx.params.messageId ?? '');
  if (!messageId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('messageId', 'invalid_format', 'Use a valid UUID.')],
    });
  }

  const viewer = ctx.store.chat.findMember(conv, auth.caller.orgId, auth.caller.userId);
  const msg = findVisibleMessage(ctx.store, conv, viewer, messageId);
  if (!msg) return errorResponse('not_found', ctx.requestId);

  return jsonResponse(messageForReader(ctx.store, conv, viewer, msg), 200, ctx.requestId);
}

export function handleListReplies(ctx: RequestContext): Response {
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

  const messageId = parseUuid(ctx.params.messageId ?? '');
  if (!messageId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('messageId', 'invalid_format', 'Use a valid UUID.')],
    });
  }

  const rootMsg = findVisibleMessage(ctx.store, conv, ctx.store.chat.findMember(conv, auth.caller.orgId, auth.caller.userId), messageId);
  if (!rootMsg || messageId === NIL_UUID) return errorResponse('not_found', ctx.requestId);

  if (ctx.store.chat.extras.threadRootId(rootMsg.id) !== null) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('messageId', 'invalid', 'Message is a reply, not a thread root.')],
    });
  }

  const query = parseRawQuery(ctx.rawQuery);
  const errors: FieldError[] = [];
  const limit = parseChatLimit(query, MAX_REPLY_LIMIT, errors);

  const hasAfter = query.invalidKeys.has('afterSeq') || query.values.has('afterSeq');
  const hasBefore = query.invalidKeys.has('beforeSeq') || query.values.has('beforeSeq');
  const hasCursor = query.invalidKeys.has('cursor') || query.values.has('cursor');

  const afterSeq = parseNonNegQueryInt(
    query.values.get('afterSeq'),
    query.invalidKeys.has('afterSeq'),
    'afterSeq',
    errors
  );
  const beforeSeq = parseNonNegQueryInt(
    query.values.get('beforeSeq'),
    query.invalidKeys.has('beforeSeq'),
    'beforeSeq',
    errors
  );

  let cursor: ReplyCursor | null = null;
  if (query.invalidKeys.has('cursor')) {
    errors.push(fieldError('cursor', 'invalid', 'Use a valid cursor for this thread.'));
  } else if (query.values.has('cursor')) {
    cursor = parseReplyCursor(query.values.get('cursor') ?? '', convId, rootMsg.id);
    if (!cursor) {
      errors.push(fieldError('cursor', 'invalid', 'Use a valid cursor for this thread.'));
    }
  }

  const presentCount = Number(hasAfter) + Number(hasBefore) + Number(hasCursor);
  if (presentCount > 1) {
    if (hasBefore) {
      errors.push(fieldError('beforeSeq', 'conflict', 'Provide at most one of afterSeq, beforeSeq, or cursor.'));
    }
    if (hasCursor) {
      errors.push(fieldError('cursor', 'conflict', 'Provide at most one of afterSeq, beforeSeq, or cursor.'));
    }
  }

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  let direction: 'forward' | 'backward' = 'forward';
  let seqAnchor: number | null = null;
  if (afterSeq !== null) {
    direction = 'forward';
    seqAnchor = afterSeq;
  } else if (beforeSeq !== null) {
    direction = 'backward';
    seqAnchor = beforeSeq;
  } else if (cursor !== null) {
    direction = cursor.dir;
    seqAnchor = cursor.seq;
  }

  const viewer = ctx.store.chat.findMember(conv, auth.caller.orgId, auth.caller.userId);
  const all = visibleMessages(ctx.store, conv, viewer).filter(
    (m) => ctx.store.chat.extras.threadRootId(m.id) === rootMsg.id
  );
  let rows: MessageRecord[];
  if (direction === 'forward') {
    rows = seqAnchor === null ? [...all] : all.filter((m) => m.seq > seqAnchor);
    rows.sort((a, b) => a.seq - b.seq);
  } else {
    rows = seqAnchor === null ? [...all] : all.filter((m) => m.seq < seqAnchor);
    rows.sort((a, b) => b.seq - a.seq);
  }

  const hasMore = rows.length > limit;
  if (hasMore) {
    rows = rows.slice(0, limit);
  }
  if (direction === 'backward') {
    rows.reverse();
  }

  const data = rows.map((r) => messageForReader(ctx.store, conv, viewer, r));
  let nextCursor: string | null = null;
  if (hasMore && data.length > 0) {
    const anchorSeq = direction === 'forward' ? data[data.length - 1].seq : data[0].seq;
    nextCursor = encodeJsonCursor({
      v: 1,
      cid: convId,
      rid: rootMsg.id,
      dir: direction,
      seq: anchorSeq,
    } satisfies ReplyCursor);
  }

  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}
