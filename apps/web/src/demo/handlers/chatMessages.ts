import { type AttachmentResponse, type MessageRecord } from '../chatStore';
import { findMessageInConversation } from '../chatStoreMessages';
import {
  findVisibleMessage,
  visibleMessages,
} from '../chatHistoryVisibility';
import { onDemoMessageCreated } from '../chatNotificationSource';
import {
  charLength,
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  parseRawQuery,
  parseUuid,
  trimWhitespace,
} from '../http';
import { type RequestContext, resolveCaller } from './auth';
import { unwritableRefusal } from './chatArchive';
import {
  publishMessageCreated,
  publishMessageMentioned,
  publishMessageReplied,
  publishMessageUpdated,
} from './chatEvents';
import {
  filterStoredMentionUserIds,
  groupMentionNoticesFor,
  normalizeMentionsForHash,
  parseSendMentions,
  dropDeletedMentionGroups,
  resolveVisibleMentionGroups,
  sameMentionsHash,
  withGroupNotices,
} from './chatMentions';
import { mentionedUserIdsForSend } from '../chatThreadNotifications';
import { notifyQuotedAuthor } from '../chatQuoteNotifications';
import { findQuoteTarget, messageForReader, QUOTE_TARGET_REFUSED } from '../chatQuotes';
import {
  checkBodyLimit,
  decodeJsonCursor,
  encodeJsonCursor,
  isExtDmSendAllowed,
  isPlainObject,
  MAX_CHAT_BODY_BYTES,
  NIL_UUID,
  parseChatJsonBody,
  parseChatLimit,
  requireConversationMember,
  sameStringArray,
} from './chatShared';
import { randomUuid } from '../../lib/randomUuid';
import { IDEMPOTENCY_KEY_MESSAGE, isValidIdempotencyKey } from './chatIdempotencyKey';

const MAX_MESSAGE_LIMIT = 100;
const MAX_MESSAGE_BODY_LEN = 4000;
const MAX_ATTACHMENTS_PER_MESSAGE = 10;

const WHOLE_INT_RE = /^[+-]?\d+$/;
const MESSAGE_KEYS = new Set([
  'body',
  'attachmentIds',
  'threadRootId',
  'replyToMessageId',
  'mentionUserIds',
  'mentionGroupIds',
  'hasMentionAll',
]);
const MESSAGE_CURSOR_KEYS = new Set(['v', 'cid', 'dir', 'seq']);

interface MessageCursor {
  v: 1;
  cid: string;
  dir: 'forward' | 'backward';
  seq: number;
}

function hasBadMessageControlChars(value: string): boolean {
  for (const ch of value) {
    if (ch === '\n' || ch === '\t') continue;
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true;
  }
  return false;
}

export function parseNonNegQueryInt(
  raw: string | undefined,
  invalidDecode: boolean,
  field: string,
  errors: FieldError[]
): number | null {
  if (invalidDecode) {
    errors.push(fieldError(field, 'invalid', 'Use an integer greater than or equal to 0.'));
    return null;
  }
  if (raw === undefined) return null;
  const trimmed = trimWhitespace(raw);
  if (!WHOLE_INT_RE.test(trimmed) || trimmed.startsWith('-')) {
    errors.push(fieldError(field, 'invalid', 'Use an integer greater than or equal to 0.'));
    return null;
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 0) {
    errors.push(fieldError(field, 'invalid', 'Use an integer greater than or equal to 0.'));
    return null;
  }
  return num;
}

export function validateMessageBodyField(
  rawBody: string,
  hasAttachments: boolean,
  errors: FieldError[]
): string {
  const storedBody = trimWhitespace(rawBody);
  if (hasBadMessageControlChars(storedBody)) {
    errors.push(fieldError('/body', 'invalid', 'Message body must not contain control characters.'));
  } else if (charLength(storedBody) > MAX_MESSAGE_BODY_LEN) {
    errors.push(fieldError('/body', 'too_long', 'Message body must be at most 4000 characters.'));
  } else if (storedBody.length === 0 && !hasAttachments) {
    errors.push(fieldError('/body', 'required', 'Provide a message body or at least one attachment.'));
  }
  return storedBody;
}

export interface ParsedMessagePage {
  limit: number;
  direction: 'forward' | 'backward';
  seqAnchor: number | null;
}

export function parseMessageListQuery(
  rawQuery: string | undefined,
  targetId: string
): { ok: true; page: ParsedMessagePage } | { ok: false; errors: FieldError[] } {
  const query = parseRawQuery(rawQuery);
  const errors: FieldError[] = [];
  const limit = parseChatLimit(query, MAX_MESSAGE_LIMIT, errors);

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

  let cursor: MessageCursor | null = null;
  if (query.invalidKeys.has('cursor')) {
    errors.push(fieldError('cursor', 'invalid', 'Use a valid cursor for this conversation.'));
  } else if (query.values.has('cursor')) {
    cursor = parseMessageCursor(query.values.get('cursor') ?? '', targetId);
    if (!cursor) {
      errors.push(fieldError('cursor', 'invalid', 'Use a valid cursor for this conversation.'));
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
    return { ok: false, errors };
  }

  let direction: 'forward' | 'backward' = 'backward';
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

  return { ok: true, page: { limit, direction, seqAnchor } };
}

export function paginateMessagesBySeq<T extends { seq: number }>(
  all: readonly T[],
  targetId: string,
  page: ParsedMessagePage
): { rows: T[]; nextCursor: string | null } {
  const { limit, direction, seqAnchor } = page;
  let rows: T[];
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

  let nextCursor: string | null = null;
  if (hasMore && rows.length > 0) {
    const anchorSeq = direction === 'forward' ? rows[rows.length - 1].seq : rows[0].seq;
    nextCursor = encodeJsonCursor({
      v: 1,
      cid: targetId,
      dir: direction,
      seq: anchorSeq,
    } satisfies MessageCursor);
  }

  return { rows, nextCursor };
}

function parseMessageCursor(raw: string, conversationId: string): MessageCursor | null {
  const obj = decodeJsonCursor(raw);
  if (!obj) return null;
  for (const k of Object.keys(obj)) {
    if (!MESSAGE_CURSOR_KEYS.has(k)) return null;
  }
  if (obj.v !== 1) return null;
  if (typeof obj.cid !== 'string' || parseUuid(obj.cid) !== conversationId) return null;
  if (obj.dir !== 'forward' && obj.dir !== 'backward') return null;
  if (typeof obj.seq !== 'number' || !Number.isSafeInteger(obj.seq) || obj.seq < 0) return null;
  return { v: 1, cid: conversationId, dir: obj.dir, seq: obj.seq };
}

export async function handleSendMessage(ctx: RequestContext): Promise<Response> {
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
  if (conv.kind === 'ext_dm' && !isExtDmSendAllowed(ctx.store, conv, caller.orgId, caller.userId)) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const parsed = await parseChatJsonBody(ctx.init, ctx.requestId);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'The request body is not valid.' });
  }

  const unknownErrors = collectUnknownFields(parsed.value, MESSAGE_KEYS);
  if (unknownErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: unknownErrors });
  }
  if (caller.role === 'guest' && parsed.value.hasMentionAll === true) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const shapeErrors: FieldError[] = [];
  if (!('body' in parsed.value) || typeof parsed.value.body !== 'string') {
    shapeErrors.push(fieldError('/body', 'invalid_type', 'body must be a string.'));
  }
  if ('attachmentIds' in parsed.value && parsed.value.attachmentIds !== null) {
    if (
      !Array.isArray(parsed.value.attachmentIds) ||
      parsed.value.attachmentIds.some((id) => typeof id !== 'string')
    ) {
      shapeErrors.push(fieldError('/attachmentIds', 'invalid_type', 'attachmentIds must be an array of strings.'));
    }
  }
  if (shapeErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  const errors: FieldError[] = [];
  const rawKey = new Headers(ctx.init.headers).get('idempotency-key');
  let idempotencyKey = '';
  if (rawKey !== null && isValidIdempotencyKey(rawKey)) {
    idempotencyKey = rawKey;
  } else {
    errors.push(fieldError('Idempotency-Key', 'invalid', IDEMPOTENCY_KEY_MESSAGE));
  }

  const rawAttIds = (parsed.value.attachmentIds as string[] | null | undefined) ?? [];
  const parsedAttachments: Array<{ idx: number; blobId: string | null }> = [];
  if (rawAttIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    errors.push(fieldError('/attachmentIds', 'too_many', 'Attach at most 10 files per message.'));
  } else {
    const seen = new Set<string>();
    for (let idx = 0; idx < rawAttIds.length; idx += 1) {
      const id = parseUuid(rawAttIds[idx]);
      if (!id || id === NIL_UUID) {
        errors.push(fieldError(`/attachmentIds/${idx}`, 'invalid', 'Use a valid attachment id.'));
        parsedAttachments.push({ idx, blobId: null });
      } else if (seen.has(id)) {
        errors.push(fieldError(`/attachmentIds/${idx}`, 'duplicate', 'Duplicate attachment id.'));
        parsedAttachments.push({ idx, blobId: null });
      } else {
        seen.add(id);
        parsedAttachments.push({ idx, blobId: id });
      }
    }
  }

  const storedBody = validateMessageBodyField(parsed.value.body as string, rawAttIds.length > 0, errors);

  const attachments: AttachmentResponse[] = [];
  for (const { idx, blobId } of parsedAttachments) {
    if (!blobId) continue;
    const blob = ctx.store.chat.blobs.get(blobId);
    if (!blob || blob.orgId !== caller.orgId || blob.status !== 'ready') {
      errors.push(
        fieldError(`/attachmentIds/${idx}`, 'invalid', 'Attachment must be a ready blob in your organization.')
      );
      continue;
    }
    if (blob.ownerUserId !== caller.userId) {
      errors.push(fieldError(`/attachmentIds/${idx}`, 'invalid', 'Caller lacks viewer permission on this blob.'));
      continue;
    }
    attachments.push({
      blobId: blob.id,
      filename: blob.filename,
      contentType: blob.contentType,
      sizeBytes: blob.sizeBytes,
    });
  }

  let threadRootId: string | null = null;
  let rootMsg: MessageRecord | undefined;
  if ('threadRootId' in parsed.value && parsed.value.threadRootId !== null && parsed.value.threadRootId !== undefined) {
    if (typeof parsed.value.threadRootId !== 'string') {
      errors.push(fieldError('/threadRootId', 'invalid_type', 'threadRootId must be a string.'));
    } else {
      const parsedRootId = parseUuid(parsed.value.threadRootId);
      if (!parsedRootId || parsedRootId === NIL_UUID) {
        errors.push(fieldError('/threadRootId', 'invalid', 'Use a valid message id.'));
      } else {
        const viewerRow = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
        const candidate = findVisibleMessage(ctx.store, conv, viewerRow, parsedRootId);
        if (!candidate) {
          errors.push(fieldError('/threadRootId', 'invalid', 'threadRootId must reference a message in this conversation.'));
        } else if (ctx.store.chat.extras.threadRootId(candidate.id) !== null) {
          errors.push(fieldError('/threadRootId', 'invalid', 'Cannot reply to a reply.'));
        } else if (candidate.kind === 'system') {
          errors.push(fieldError('/threadRootId', 'invalid', 'Cannot reply to a system message.'));
        } else {
          rootMsg = candidate;
          threadRootId = candidate.id;
        }
      }
    }
  }

  // W2-17: the quoted message. Its visibility and scope are checked after the replay and the archive check.
  let replyToId: string | null = null;
  if ('replyToMessageId' in parsed.value && parsed.value.replyToMessageId !== null) {
    if (typeof parsed.value.replyToMessageId !== 'string') {
      errors.push(fieldError('/replyToMessageId', 'invalid_type', 'replyToMessageId must be a string.'));
    } else {
      const parsedQuoteId = parseUuid(parsed.value.replyToMessageId);
      if (!parsedQuoteId || parsedQuoteId === NIL_UUID) {
        errors.push(fieldError('/replyToMessageId', 'invalid', 'Use a valid message id.'));
      } else {
        replyToId = parsedQuoteId;
      }
    }
  }

  const parsedMentions = parseSendMentions(parsed.value, errors);

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  // The idempotency hash covers the ids the client sent, before visibility, so a replay after a
  // group is deleted matches the first send (W2-12).
  const resolvedGroups = resolveVisibleMentionGroups(ctx.store, caller, conv, parsedMentions.rawGroupIds);
  const mentionsHash = normalizeMentionsForHash(
    parsedMentions.rawMentionIds,
    parsedMentions.hasMentionAll,
    parsedMentions.rawGroupIds
  );
  const attachmentIds = attachments.map((a) => a.blobId);
  const senderRow = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
  const existing = ctx.store.chat.getIdempotency(convId, caller.userId, idempotencyKey);
  if (existing) {
    // Routes 8 and 26 share one key space and one request hash: a card record never matches a text send.
    if (
      existing.cardHash !== null ||
      existing.storedBody !== storedBody ||
      !sameStringArray(existing.attachmentIds, attachmentIds) ||
      existing.threadRootId !== threadRootId ||
      existing.quotedMessageId !== replyToId ||
      !sameMentionsHash(existing.mentionsHash, mentionsHash)
    ) {
      return errorResponse('conflict', ctx.requestId, {
        message: 'Idempotency-Key was already used for a different message.',
      });
    }
    const live = findMessageInConversation(ctx.store, convId, existing.messageId);
    const replayMsg = live ? messageForReader(ctx.store, conv, senderRow, live) : existing.message;
    return jsonResponse(withGroupNotices(replayMsg, existing.groupMentionNotices), 201, ctx.requestId);
  }

  const unwritable = unwritableRefusal(ctx, conv);
  if (unwritable) return unwritable;

  let quotedRecord: MessageRecord | undefined;
  if (replyToId !== null) {
    quotedRecord = findQuoteTarget(ctx.store, conv, senderRow, replyToId, threadRootId);
    if (!quotedRecord) {
      return errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('/replyToMessageId', 'invalid', QUOTE_TARGET_REFUSED)],
      });
    }
  }

  const storedMentionUserIds = filterStoredMentionUserIds(
    ctx.store,
    conv,
    caller.userId,
    parsedMentions.rawMentionIds
  );

  // A group deleted since it was resolved is dropped now, so it is not stored (W2-15).
  const writtenGroups = dropDeletedMentionGroups(ctx.store, caller.orgId, resolvedGroups);
  const mentionGroupIds = writtenGroups.map((g) => g.groupId);
  const groupNotices = groupMentionNoticesFor(writtenGroups);

  conv.lastSeq += 1;
  const seq = conv.lastSeq;
  const now = ctx.store.nowIso();
  const record: MessageRecord = {
    id: randomUuid(),
    conversationId: convId,
    seq,
    threadSeq: rootMsg ? rootMsg.seq : seq,
    senderId: caller.userId,
    kind: 'text',
    body: storedBody,
    attachments,
    createdAt: now,
    card: null,
    system: null,
  };

  let list = ctx.store.chat.messagesByConversation.get(convId);
  if (!list) {
    list = [];
    ctx.store.chat.messagesByConversation.set(convId, list);
  }
  ctx.store.chat.extras.initMessage(
    record.id,
    threadRootId,
    {
      mentionUserIds: storedMentionUserIds,
      mentionGroupIds,
      hasMentionAll: parsedMentions.hasMentionAll,
    },
    quotedRecord?.id ?? null
  );
  if (rootMsg) {
    ctx.store.chat.extras.recordReply(rootMsg.id, now);
  }
  list.push(record);

  const wireMsg = messageForReader(ctx.store, conv, senderRow, record);
  ctx.store.chat.setIdempotency(convId, caller.userId, idempotencyKey, {
    storedBody,
    attachmentIds,
    threadRootId,
    quotedMessageId: quotedRecord?.id ?? null,
    mentionsHash,
    cardHash: null,
    messageId: record.id,
    message: wireMsg,
    groupMentionNotices: groupNotices,
  });

  const senderMember = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
  if (senderMember) {
    senderMember.lastReadSeq = Math.max(senderMember.lastReadSeq, seq);
  }
  conv.lastMessageAt = now;
  conv.lastMessageOrder = ctx.store.chat.nextOrder();
  conv.updatedAt = now;

  // The same message's mention targets: a reply does not also notify them (W2-14).
  const mentionedIds = mentionedUserIdsForSend(
    ctx.store, conv, caller.userId,
    storedMentionUserIds, parsedMentions.hasMentionAll,
    resolvedGroups.flatMap((g) => g.memberIds)
  );

  // Quote before thread reply: the quoted author gets chat_quote_reply, so the thread fan-out skips them.
  const quoteNotified = quotedRecord
    ? notifyQuotedAuthor(ctx.store, conv, record, quotedRecord, mentionedIds)
    : new Set<string>();

  publishMessageCreated(ctx.store, conv, wireMsg);
  if (rootMsg) {
    publishMessageUpdated(ctx.store, conv, ctx.store.chat.extras.toMessageResponse(rootMsg));
    publishMessageReplied(ctx.store, conv, rootMsg, record, caller.userId, new Set([...mentionedIds, ...quoteNotified]));
  }
  onDemoMessageCreated(ctx.store, conv, record, mentionedIds);
  publishMessageMentioned(
    ctx.store,
    conv,
    record,
    caller.userId,
    storedMentionUserIds,
    parsedMentions.hasMentionAll,
    writtenGroups.flatMap((g) => g.memberIds)
  );

  return jsonResponse(withGroupNotices(wireMsg, groupNotices), 201, ctx.requestId);
}

export function handleListMessages(ctx: RequestContext): Response {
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

  const parsed = parseMessageListQuery(ctx.rawQuery, convId);
  if (!parsed.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: parsed.errors });
  }

  const viewerRow = ctx.store.chat.findMember(conv, auth.caller.orgId, auth.caller.userId);
  const all = viewerRow ? visibleMessages(ctx.store, conv, viewerRow) : [];
  const page = paginateMessagesBySeq(all, convId, parsed.page);
  const data = page.rows.map((r) => messageForReader(ctx.store, conv, viewerRow, r));

  return jsonResponse({ data, nextCursor: page.nextCursor }, 200, ctx.requestId);
}
