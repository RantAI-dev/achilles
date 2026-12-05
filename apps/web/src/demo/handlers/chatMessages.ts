import { type AttachmentResponse, type MessageRecord } from '../chatStore';
import { findMessageInConversation } from '../chatStoreMessages';
import {
  findVisibleMessage,
  unreadCountFor,
  visibleAttachmentBlob,
  visibleMessages,
} from '../chatHistoryVisibility';
import { onDemoConversationRead, onDemoMessageCreated } from '../chatNotificationSource';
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
import { issueDemoBlobDownload } from './blobs';
import { unwritableRefusal } from './chatArchive';
import {
  publishMessageCreated,
  publishMessageMentioned,
  publishMessageReplied,
  publishMessageUpdated,
  publishReadEvents,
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

const MAX_MESSAGE_LIMIT = 100;
const MAX_MESSAGE_BODY_LEN = 4000;
const MAX_ATTACHMENTS_PER_MESSAGE = 10;
const MAX_IDEMPOTENCY_KEY_LEN = 128;

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._-]+$/;
const WHOLE_INT_RE = /^[+-]?\d+$/;
const MESSAGE_KEYS = new Set([
  'body',
  'attachmentIds',
  'threadRootId',
  'mentionUserIds',
  'mentionGroupIds',
  'hasMentionAll',
]);
const MESSAGE_CURSOR_KEYS = new Set(['v', 'cid', 'dir', 'seq']);
const LAST_READ_SEQ_TOKEN_RE = /"lastReadSeq"\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/;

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

  const storedBody = trimWhitespace(parsed.value.body as string);
  if (hasBadMessageControlChars(storedBody)) {
    errors.push(fieldError('/body', 'invalid', 'Message body must not contain control characters.'));
  } else if (charLength(storedBody) > MAX_MESSAGE_BODY_LEN) {
    errors.push(fieldError('/body', 'too_long', 'Message body must be at most 4000 characters.'));
  } else if (storedBody.length === 0 && rawAttIds.length === 0) {
    errors.push(fieldError('/body', 'required', 'Provide a message body or at least one attachment.'));
  }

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
  const existing = ctx.store.chat.getIdempotency(convId, caller.userId, idempotencyKey);
  if (existing) {
    // Routes 8 and 26 share one key space and one request hash: a card record never matches a text send.
    if (
      existing.cardHash !== null ||
      existing.storedBody !== storedBody ||
      !sameStringArray(existing.attachmentIds, attachmentIds) ||
      existing.threadRootId !== threadRootId ||
      !sameMentionsHash(existing.mentionsHash, mentionsHash)
    ) {
      return errorResponse('conflict', ctx.requestId, {
        message: 'Idempotency-Key was already used for a different message.',
      });
    }
    const live = findMessageInConversation(ctx.store, convId, existing.messageId);
    const replayMsg = live ? ctx.store.chat.extras.toMessageResponse(live) : existing.message;
    return jsonResponse(withGroupNotices(replayMsg, existing.groupMentionNotices), 201, ctx.requestId);
  }

  const unwritable = unwritableRefusal(ctx, conv);
  if (unwritable) return unwritable;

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
    id: crypto.randomUUID(),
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
  ctx.store.chat.extras.initMessage(record.id, threadRootId, {
    mentionUserIds: storedMentionUserIds,
    mentionGroupIds,
    hasMentionAll: parsedMentions.hasMentionAll,
  });
  if (rootMsg) {
    ctx.store.chat.extras.recordReply(rootMsg.id, now);
  }
  list.push(record);

  const wireMsg = ctx.store.chat.extras.toMessageResponse(record);
  ctx.store.chat.setIdempotency(convId, caller.userId, idempotencyKey, {
    storedBody,
    attachmentIds,
    threadRootId,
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

  publishMessageCreated(ctx.store, conv, wireMsg);
  if (rootMsg) {
    publishMessageUpdated(ctx.store, conv, ctx.store.chat.extras.toMessageResponse(rootMsg));
    publishMessageReplied(ctx.store, conv, rootMsg, record, caller.userId, mentionedIds);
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

  const query = parseRawQuery(ctx.rawQuery);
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
    cursor = parseMessageCursor(query.values.get('cursor') ?? '', convId);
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
    return errorResponse('invalid_request', ctx.requestId, { errors });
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

  const viewerRow = ctx.store.chat.findMember(conv, auth.caller.orgId, auth.caller.userId);
  const all = viewerRow ? visibleMessages(ctx.store, conv, viewerRow) : [];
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

  const data = rows.map((r) => ctx.store.chat.extras.toMessageResponse(r));
  let nextCursor: string | null = null;
  if (hasMore && data.length > 0) {
    const anchorSeq = direction === 'forward' ? data[data.length - 1].seq : data[0].seq;
    nextCursor = encodeJsonCursor({
      v: 1,
      cid: convId,
      dir: direction,
      seq: anchorSeq,
    } satisfies MessageCursor);
  }

  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}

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

export function handleDownloadAttachment(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const convId = parseUuid(ctx.params.id ?? '');
  if (!convId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Use a valid UUID.')],
    });
  }
  const blobId = parseUuid(ctx.params.blobId ?? '');
  if (!blobId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('blobId', 'invalid_format', 'Use a valid UUID.')],
    });
  }

  const conv = requireConversationMember(ctx.store, convId, auth.caller.orgId, auth.caller.userId);
  if (!conv) return errorResponse('not_found', ctx.requestId);
  if (blobId === NIL_UUID) return errorResponse('not_found', ctx.requestId);

  const viewerRow = ctx.store.chat.findMember(conv, auth.caller.orgId, auth.caller.userId);
  const blob = viewerRow ? visibleAttachmentBlob(ctx.store, conv, viewerRow, blobId) : undefined;
  if (!blob) return errorResponse('not_found', ctx.requestId);

  return issueDemoBlobDownload(ctx, auth.caller.orgId, blob);
}
