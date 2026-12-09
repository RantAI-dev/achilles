import type { Buzz, BuzzAck, PendingBuzz } from '../../api/clients/chatBuzz';
import {
  activeEligibleMembers,
  type ConversationMemberRecord,
  type ConversationRecord,
  type MessageRecord,
} from '../chatStore';
import type { BuzzRecord, BuzzRecipientRecord } from '../chatStoreBuzz';
import {
  buildEventPreview,
  findActiveEligibleMember,
  findMessageInConversation,
} from '../chatStoreMessages';
import {
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  parseRawQuery,
  parseUuid,
} from '../http';
import { findVisibleMessage, isVisibleToMember } from '../chatHistoryVisibility';
import { unwritableRefusal } from './chatArchive';
import { isActiveOrgMember } from './chatShared';
import type { DemoStore } from '../store';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import {
  publishMessageBuzzAcknowledged,
  publishMessageBuzzed,
  publishMessageUpdated,
} from './chatEvents';
import {
  decodeJsonCursor,
  encodeJsonCursor,
  isExtDmSendAllowed,
  isPlainObject,
  NIL_UUID,
  parseChatJsonBody,
  parseChatLimit,
  requireConversationMember,
  sameStringArray,
} from './chatShared';
import { randomUuid } from '../../lib/randomUuid';

const MAX_BUZZES_PER_MESSAGE = 5;
const MAX_BUZZ_RECIPIENTS = 499;
const MAX_PENDING_BUZZ_LIMIT = 100;
const MAX_IDEMPOTENCY_KEY_LEN = 128;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._-]+$/;
const BUZZ_BODY_KEYS = new Set(['recipientIds', 'isAll']);
const PENDING_CURSOR_KEYS = new Set(['v', 'order', 'id']);

interface PendingBuzzCursor {
  v: 1;
  order: number;
  id: string;
}

function parsePendingCursor(raw: string): PendingBuzzCursor | null {
  const obj = decodeJsonCursor(raw);
  if (!obj) return null;
  for (const k of Object.keys(obj)) {
    if (!PENDING_CURSOR_KEYS.has(k)) return null;
  }
  if (obj.v !== 1) return null;
  if (typeof obj.order !== 'number' || !Number.isSafeInteger(obj.order) || obj.order < 0) return null;
  if (typeof obj.id !== 'string') return null;
  const id = parseUuid(obj.id);
  if (!id || id === NIL_UUID) return null;
  return { v: 1, order: obj.order, id };
}

function renderBuzz(
  store: DemoStore,
  conv: ConversationRecord,
  msg: MessageRecord,
  buzz: BuzzRecord
): Buzz {
  const recipients = buzz.recipients
    .filter((r) => {
      const m = store.chat.findMember(conv, r.orgId, r.userId);
      return m === undefined || r.order >= m.joinedOrder;
    })
    .slice()
    .sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0))
    .map((r) => {
      const m = store.chat.findMember(conv, r.orgId, r.userId);
      return {
        userId: r.userId,
        isRead: m !== undefined && m.lastReadSeq >= msg.seq,
        acknowledgedAt: r.acknowledgedAt,
      };
    });

  return {
    id: buzz.id,
    conversationId: buzz.conversationId,
    messageId: buzz.messageId,
    senderId: buzz.senderId,
    isAll: buzz.isAll,
    createdAt: buzz.createdAt,
    recipients,
  };
}

function resolveMessageTarget(ctx: RequestContext):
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

  return { ok: true, caller, conv, msg };
}

export async function handleBuzzMessage(ctx: RequestContext): Promise<Response> {
  const target = resolveMessageTarget(ctx);
  if (!target.ok) return target.response;
  const { caller, conv, msg } = target;

  if (caller.role === 'guest') {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (conv.kind === 'ext_dm' && !isExtDmSendAllowed(ctx.store, conv, caller.orgId, caller.userId)) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (msg.senderId !== caller.userId) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (msg.kind === 'system') {
    return errorResponse('conflict', ctx.requestId, {
      message: 'System messages cannot be buzzed.',
    });
  }

  const parsed = await parseChatJsonBody(ctx.init, ctx.requestId);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'The request body is not valid.' });
  }

  const errors: FieldError[] = [];
  for (const key of Object.keys(parsed.value)) {
    if (!BUZZ_BODY_KEYS.has(key)) {
      errors.push(fieldError(`/${key}`, 'unknown_field', `Unknown field "${key}".`));
    }
  }

  const rawKey = new Headers(ctx.init.headers).get('idempotency-key');
  let idempotencyKey = '';
  if (
    rawKey !== null &&
    rawKey.length >= 1 &&
    rawKey.length <= MAX_IDEMPOTENCY_KEY_LEN &&
    IDEMPOTENCY_KEY_RE.test(rawKey) &&
    !rawKey.startsWith('sys.')
  ) {
    idempotencyKey = rawKey;
  } else {
    errors.push(
      fieldError(
        'Idempotency-Key',
        'invalid',
        'Provide an Idempotency-Key header of 1 to 128 [A-Za-z0-9._-] characters not starting with sys..'
      )
    );
  }

  const hasRecipientField =
    'recipientIds' in parsed.value &&
    parsed.value.recipientIds !== null &&
    parsed.value.recipientIds !== undefined;
  const hasIsAllField =
    'isAll' in parsed.value && parsed.value.isAll !== null && parsed.value.isAll !== undefined;

  const parsedRecipientIds: string[] = [];
  if (hasRecipientField) {
    const rawIds = parsed.value.recipientIds;
    if (!Array.isArray(rawIds)) {
      errors.push(fieldError('/recipientIds', 'invalid_type', 'recipientIds must be an array of UUIDs.'));
    } else if (rawIds.length === 0 || rawIds.length > MAX_BUZZ_RECIPIENTS) {
      errors.push(
        fieldError('/recipientIds', 'invalid', 'Provide between 1 and 499 recipientIds.')
      );
    } else {
      const seen = new Set<string>();
      for (let i = 0; i < rawIds.length; i += 1) {
        const item = rawIds[i];
        if (typeof item !== 'string') {
          errors.push(fieldError(`/recipientIds/${i}`, 'invalid_type', 'Recipient id must be a UUID string.'));
          continue;
        }
        const uid = parseUuid(item);
        if (!uid || uid === NIL_UUID) {
          errors.push(fieldError(`/recipientIds/${i}`, 'invalid', 'Use a valid recipient UUID.'));
          continue;
        }
        if (seen.has(uid)) {
          errors.push(fieldError(`/recipientIds/${i}`, 'duplicate', 'Duplicate recipient id.'));
          continue;
        }
        seen.add(uid);
        parsedRecipientIds.push(uid);
      }
    }
  }

  let isAll = false;
  if (hasIsAllField) {
    if (typeof parsed.value.isAll !== 'boolean') {
      errors.push(fieldError('/isAll', 'invalid_type', 'isAll must be a boolean.'));
    } else {
      isAll = parsed.value.isAll;
    }
  }

  if (hasRecipientField && isAll) {
    errors.push(fieldError('/isAll', 'conflict', 'Provide either recipientIds or isAll: true, not both.'));
  } else if (!hasRecipientField && !isAll) {
    errors.push(fieldError('/recipientIds', 'required', 'Provide either recipientIds or isAll: true.'));
  }

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const sortedIds = isAll ? [] : [...parsedRecipientIds].sort();
  const existingIdem = ctx.store.chat.buzz.getIdempotency(msg.id, caller.userId, idempotencyKey);
  if (existingIdem) {
    if (existingIdem.isAll !== isAll || !sameStringArray(existingIdem.recipientIds, sortedIds)) {
      return errorResponse('conflict', ctx.requestId, {
        message: 'Idempotency-Key was already used for a different buzz.',
      });
    }
    const existingBuzz = ctx.store.chat.buzz.getById(existingIdem.buzzId);
    if (existingBuzz) {
      return jsonResponse(renderBuzz(ctx.store, conv, msg, existingBuzz), 201, ctx.requestId);
    }
  }

  let targets: ConversationMemberRecord[] = [];
  if (!isAll) {
    const memberErrors: FieldError[] = [];
    for (let i = 0; i < parsedRecipientIds.length; i += 1) {
      const uid = parsedRecipientIds[i];
      if (uid === caller.userId) {
        memberErrors.push(fieldError(`/recipientIds/${i}`, 'invalid', 'You cannot buzz yourself.'));
        continue;
      }
      const member = findActiveEligibleMember(ctx.store, conv, uid);
      // W2-13: a row whose cut hides the message is treated as not a member of the conversation.
      if (!member || !isVisibleToMember(member, msg)) {
        memberErrors.push(
          fieldError(`/recipientIds/${i}`, 'invalid', 'Recipient must be an active conversation member.')
        );
        continue;
      }
      targets.push(member);
    }
    if (memberErrors.length > 0) {
      return errorResponse('invalid_request', ctx.requestId, { errors: memberErrors });
    }
  }
  // Recipient 400s and the replay come first (plan decision 6); the no-recipient conflict comes after.
  const unwritable = unwritableRefusal(ctx, conv);
  if (unwritable) return unwritable;
  if (isAll) {
    targets = activeEligibleMembers(ctx.store, conv).filter(
      (m) => m.userId !== caller.userId && isVisibleToMember(m, msg)
    );
    if (targets.length === 0 || targets.length > MAX_BUZZ_RECIPIENTS) {
      return errorResponse('conflict', ctx.requestId, {
        message: 'No eligible recipients to buzz in this conversation.',
      });
    }
  }

  if (ctx.store.chat.buzz.getMessageBuzzes(msg.id).length >= MAX_BUZZES_PER_MESSAGE) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'A message may be buzzed at most 5 times.',
    });
  }

  const now = ctx.store.nowIso();
  const order = ctx.store.chat.nextOrder();
  const buzzId = randomUuid();
  targets.sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));

  const recipientRows: BuzzRecipientRecord[] = targets.map((member) => ({
    id: randomUuid(),
    buzzId,
    conversationId: conv.id,
    messageId: msg.id,
    orgId: member.orgId,
    userId: member.userId,
    acknowledgedAt: null,
    order,
  }));

  const buzzRecord: BuzzRecord = {
    id: buzzId,
    conversationId: conv.id,
    messageId: msg.id,
    senderOrgId: caller.orgId,
    senderId: caller.userId,
    isAll,
    createdAt: now,
    order,
    recipients: recipientRows,
  };

  ctx.store.chat.buzz.addBuzz(buzzRecord);
  ctx.store.chat.buzz.setIdempotency(msg.id, caller.userId, idempotencyKey, {
    isAll,
    recipientIds: sortedIds,
    buzzId,
  });

  ctx.store.chat.extras.recordBuzz(msg.id, now);
  const wireMsg = ctx.store.chat.extras.toMessageResponse(msg);

  publishMessageUpdated(ctx.store, conv, wireMsg);
  publishMessageBuzzed(ctx.store, conv, msg, buzzId, caller.userId, targets);

  return jsonResponse(renderBuzz(ctx.store, conv, msg, buzzRecord), 201, ctx.requestId);
}

export function handleListBuzzes(ctx: RequestContext): Response {
  const target = resolveMessageTarget(ctx);
  if (!target.ok) return target.response;
  const { caller, conv, msg } = target;

  const callerMember = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
  if (!callerMember) return errorResponse('not_found', ctx.requestId);

  const isSender = msg.senderId === caller.userId;
  // A recipient sees only the buzzes that name them (docs/chat.md route 22).
  const buzzes = ctx.store.chat.buzz
    .getMessageBuzzes(msg.id)
    .filter(
      (b) =>
        isSender ||
        b.recipients.some(
          (r) =>
            r.orgId === caller.orgId &&
            r.userId === caller.userId &&
            r.order >= callerMember.joinedOrder
        )
    );
  if (buzzes.length === 0 && !isSender) {
    return errorResponse('not_found', ctx.requestId);
  }

  const data = buzzes
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((b) => renderBuzz(ctx.store, conv, msg, b));

  return jsonResponse({ data, nextCursor: null }, 200, ctx.requestId);
}

export function handleAckBuzz(ctx: RequestContext): Response {
  const target = resolveMessageTarget(ctx);
  if (!target.ok) return target.response;
  const { caller, conv, msg } = target;

  const callerMember = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
  if (!callerMember) return errorResponse('not_found', ctx.requestId);

  const rows = ctx.store.chat.buzz
    .listRecipientRowsForMessageUser(msg.id, caller.orgId, caller.userId)
    .filter(({ recipient }) => recipient.order >= callerMember.joinedOrder);

  if (rows.length === 0) {
    return errorResponse('not_found', ctx.requestId);
  }

  const pending = rows.filter(({ recipient }) => recipient.acknowledgedAt === null);
  if (pending.length === 0) {
    let latestAck = rows[0].recipient.acknowledgedAt!;
    for (const { recipient } of rows) {
      if (recipient.acknowledgedAt && recipient.acknowledgedAt > latestAck) {
        latestAck = recipient.acknowledgedAt;
      }
    }
    const answer: BuzzAck = { messageId: msg.id, acknowledgedAt: latestAck };
    return jsonResponse(answer, 200, ctx.requestId);
  }

  const now = ctx.store.nowIso();
  for (const { buzz, recipient } of pending) {
    recipient.acknowledgedAt = now;
    publishMessageBuzzAcknowledged(
      ctx.store,
      conv,
      msg,
      buzz.id,
      caller.orgId,
      caller.userId,
      now
    );
  }

  const answer: BuzzAck = { messageId: msg.id, acknowledgedAt: now };
  return jsonResponse(answer, 200, ctx.requestId);
}

/**
 * Route-24 row selection, mirroring the server SQL (`list_pending_buzz_rows` in
 * crates/achilles-message/src/buzz_queries.rs): the recipient row is unacknowledged, the caller is
 * still an active org member (`om.deactivated_at IS NULL AND u.status = 'active'`), holds a roster
 * row for the conversation (that row doubles as the `member` permission tuple here) created no
 * later than the recipient row (`mbr.created_at >= cm.created_at`), and the message still exists.
 */
export function selectPendingBuzzRows(
  store: DemoStore,
  callerOrgId: string,
  callerUserId: string,
  rows: Array<{ buzz: BuzzRecord; recipient: BuzzRecipientRecord }>
): Array<{ buzz: BuzzRecord; recipient: BuzzRecipientRecord }> {
  if (!isActiveOrgMember(store, callerOrgId, callerUserId)) return [];
  return rows.filter(({ recipient }) => {
    if (recipient.acknowledgedAt !== null) return false;
    const conv = store.chat.conversations.get(recipient.conversationId);
    if (!conv) return false;
    const member = store.chat.findMember(conv, callerOrgId, callerUserId);
    if (!member || recipient.order < member.joinedOrder) return false;
    const msg = findMessageInConversation(store, recipient.conversationId, recipient.messageId);
    return msg !== undefined && isVisibleToMember(member, msg);
  });
}

export function handleListPendingBuzzes(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const query = parseRawQuery(ctx.rawQuery);
  const errors: FieldError[] = [];
  const limit = parseChatLimit(query, MAX_PENDING_BUZZ_LIMIT, errors);

  let cursor: PendingBuzzCursor | null = null;
  if (query.invalidKeys.has('cursor')) {
    errors.push(fieldError('cursor', 'invalid', 'Use a valid pending buzz cursor.'));
  } else if (query.values.has('cursor')) {
    cursor = parsePendingCursor(query.values.get('cursor') ?? '');
    if (!cursor) {
      errors.push(fieldError('cursor', 'invalid', 'Use a valid pending buzz cursor.'));
    }
  }
  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const candidateRows = selectPendingBuzzRows(
    ctx.store,
    caller.orgId,
    caller.userId,
    ctx.store.chat.buzz.listRecipientRowsForUser(caller.orgId, caller.userId)
  );

  candidateRows.sort((a, b) => {
    if (a.recipient.order !== b.recipient.order) {
      return b.recipient.order - a.recipient.order;
    }
    return a.recipient.id > b.recipient.id ? -1 : a.recipient.id < b.recipient.id ? 1 : 0;
  });

  const filtered = cursor
    ? candidateRows.filter(({ recipient }) => {
        if (recipient.order !== cursor.order) return recipient.order < cursor.order;
        return recipient.id < cursor.id;
      })
    : candidateRows;

  const hasMore = filtered.length > limit;
  const pageRows = hasMore ? filtered.slice(0, limit) : filtered;

  const data: PendingBuzz[] = pageRows.map(({ buzz, recipient }) => {
    const msg = findMessageInConversation(ctx.store, recipient.conversationId, recipient.messageId)!;
    return {
      buzzId: buzz.id,
      conversationId: buzz.conversationId,
      messageId: buzz.messageId,
      senderId: msg.senderId,
      preview: buildEventPreview(msg.body),
      createdAt: buzz.createdAt,
    };
  });

  let nextCursor: string | null = null;
  if (hasMore && pageRows.length > 0) {
    const last = pageRows[pageRows.length - 1].recipient;
    nextCursor = encodeJsonCursor({
      v: 1,
      order: last.order,
      id: last.id,
    } satisfies PendingBuzzCursor);
  }

  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}
