import type { CardView } from '../chatStore';
import type { MessageRecord } from '../chatStore';
import { findMessageInConversation } from '../chatStoreMessages';
import { findVisibleMessage } from '../chatHistoryVisibility';
import { onDemoMessageCreated } from '../chatNotificationSource';
import {
  isCardViewWithinLimits,
  stableJsonString,
} from '../chatStoreCards';
import { errorResponse, type FieldError, fieldError, jsonResponse, parseUuid } from '../http';
import { type RequestContext, resolveCaller } from './auth';
import { unwritableRefusal } from './chatArchive';
import { messageForReader } from '../chatQuotes';
import { publishMessageCreated, publishMessageUpdated } from './chatEvents';
import {
  checkBodyLimit,
  isExtDmSendAllowed,
  isPlainObject,
  MAX_CHAT_BODY_BYTES,
  parseChatJsonBody,
  requireConversationMember,
} from './chatShared';
import { randomUuid } from '../../lib/randomUuid';

const MAX_IDEMPOTENCY_KEY_LEN = 128;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._-]+$/;
const CARD_BODY_KEYS = new Set(['cardType', 'input']);
const CARD_ACTION_KEYS = new Set(['actionId', 'value']);

function parseIdempotencyKey(ctx: RequestContext, errors: FieldError[]): string {
  const rawKey = new Headers(ctx.init.headers).get('idempotency-key');
  if (
    rawKey !== null &&
    rawKey.length >= 1 &&
    rawKey.length <= MAX_IDEMPOTENCY_KEY_LEN &&
    IDEMPOTENCY_KEY_RE.test(rawKey) &&
    !rawKey.startsWith('sys.')
  ) {
    return rawKey;
  }
  errors.push(
    fieldError(
      'Idempotency-Key',
      'invalid',
      'Provide an Idempotency-Key header of 1 to 128 [A-Za-z0-9._-] characters not starting with sys..'
    )
  );
  return '';
}

/**
 * Route 26 (docs/chat.md PR3b): post a card message. Checks run in spec order: malformed `{id}`
 * 400, not a member 404, guest 403, an ext_dm with an inactive contact pair 403, then body, key
 * and cardType reported together, then the handler's input errors, then idempotency replay.
 */
export async function handlePostCard(ctx: RequestContext): Promise<Response> {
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
  if (caller.role === 'guest') {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (conv.kind === 'ext_dm' && !isExtDmSendAllowed(ctx.store, conv, caller.orgId, caller.userId)) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const parsed = await parseChatJsonBody(ctx.init, ctx.requestId);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'The request body is not valid.' });
  }

  const errors: FieldError[] = [];
  for (const key of Object.keys(parsed.value)) {
    if (!CARD_BODY_KEYS.has(key)) {
      errors.push(fieldError(`/${key}`, 'unknown_field', `Unknown field "${key}".`));
    }
  }
  const idempotencyKey = parseIdempotencyKey(ctx, errors);

  const rawCardType = parsed.value.cardType;
  if (typeof rawCardType !== 'string') {
    errors.push(fieldError('/cardType', 'invalid_type', 'cardType must be a string.'));
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }
  const handler = ctx.store.chat.cards.get(rawCardType);
  if (!handler || !handler.isClientCreatable) {
    errors.push(
      fieldError('/cardType', 'invalid', 'That card type does not exist or clients may not create it.')
    );
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }
  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const created = handler.create(caller.userId, parsed.value.input);
  if (!created.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: created.errors });
  }
  // The server checks the limits while it prepares the card, before the replay and the archive check.
  if (!isCardViewWithinLimits(created.view)) {
    // A handler whose view breaks the CardView limits writes nothing (docs/chat.md PR3b).
    return errorResponse('internal', ctx.requestId);
  }

  const inputKey = stableJsonString(created.normalized);
  const existing = ctx.store.chat.getIdempotency(convId, caller.userId, idempotencyKey);
  if (existing) {
    const sameCard =
      existing.cardHash !== null &&
      existing.cardHash.cardType === rawCardType &&
      existing.cardHash.inputKey === inputKey;
    if (!sameCard) {
      return errorResponse('conflict', ctx.requestId, {
        message: 'Idempotency-Key was already used for a different request.',
      });
    }
    const live = findMessageInConversation(ctx.store, convId, existing.messageId);
    const replayViewer = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
    const replayMsg = live ? messageForReader(ctx.store, conv, replayViewer, live) : existing.message;
    return jsonResponse(replayMsg, 201, ctx.requestId);
  }
  // A replay above still answers; a new card in an archived (W2-10) or dissolved (W2-11) group is refused, as on
  // the server.
  const unwritable = unwritableRefusal(ctx, conv);
  if (unwritable) return unwritable;

  conv.lastSeq += 1;
  const seq = conv.lastSeq;
  const now = ctx.store.nowIso();
  const record: MessageRecord = {
    id: randomUuid(),
    conversationId: convId,
    seq,
    threadSeq: seq,
    senderId: caller.userId,
    kind: 'card',
    body: created.view.title,
    attachments: [],
    createdAt: now,
    card: created.view satisfies CardView,
    system: null,
  };

  let list = ctx.store.chat.messagesByConversation.get(convId);
  if (!list) {
    list = [];
    ctx.store.chat.messagesByConversation.set(convId, list);
  }
  list.push(record);
  ctx.store.chat.extras.initMessage(record.id, null);
  ctx.store.chat.cards.setState(record.id, { cardType: rawCardType, state: created.state });

  const senderMember = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
  if (senderMember) {
    senderMember.lastReadSeq = Math.max(senderMember.lastReadSeq, seq);
  }
  conv.lastMessageAt = now;
  conv.lastMessageOrder = ctx.store.chat.nextOrder();
  conv.updatedAt = now;

  const wireMsg = messageForReader(ctx.store, conv, senderMember, record);
  ctx.store.chat.setIdempotency(convId, caller.userId, idempotencyKey, {
    storedBody: created.view.title,
    attachmentIds: [],
    threadRootId: null,
    quotedMessageId: null,
    mentionsHash: null,
    cardHash: { cardType: rawCardType, inputKey },
    messageId: record.id,
    message: wireMsg,
    groupMentionNotices: [],
  });

  publishMessageCreated(ctx.store, conv, wireMsg);
  onDemoMessageCreated(ctx.store, conv, record);

  return jsonResponse(wireMsg, 201, ctx.requestId);
}

/**
 * Route 27 (docs/chat.md PR3b): run one action of a card message. Checks run in spec order:
 * malformed ids 400, unknown message 404, an ext_dm with an inactive contact pair 403, not a card
 * 409, body 400, an `actionId` outside the current view 400 on `/actionId`, a missing handler 409,
 * then the handler's verdict (403 / 400 on `/value...` / 409).
 */
export async function handleCardAction(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const convId = parseUuid(ctx.params.id ?? '');
  if (!convId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Use a valid UUID.')],
    });
  }

  const conv = requireConversationMember(ctx.store, convId, caller.orgId, caller.userId);
  if (!conv) return errorResponse('not_found', ctx.requestId);

  const messageId = parseUuid(ctx.params.messageId ?? '');
  if (!messageId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('messageId', 'invalid_format', 'Use a valid UUID.')],
    });
  }

  const msg = findVisibleMessage(ctx.store, conv, ctx.store.chat.findMember(conv, caller.orgId, caller.userId), messageId);
  if (!msg) return errorResponse('not_found', ctx.requestId);

  if (conv.kind === 'ext_dm' && !isExtDmSendAllowed(ctx.store, conv, caller.orgId, caller.userId)) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (msg.kind !== 'card' || msg.card === null) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'Card actions only apply to card messages.',
    });
  }

  const tooLarge = checkBodyLimit(ctx.init, MAX_CHAT_BODY_BYTES, ctx.requestId);
  if (tooLarge) return tooLarge;
  const parsed = await parseChatJsonBody(ctx.init, ctx.requestId);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'The request body is not valid.' });
  }

  const errors: FieldError[] = [];
  for (const key of Object.keys(parsed.value)) {
    if (!CARD_ACTION_KEYS.has(key)) {
      errors.push(fieldError(`/${key}`, 'unknown_field', `Unknown field "${key}".`));
    }
  }
  let actionId = '';
  if (typeof parsed.value.actionId === 'string') {
    actionId = parsed.value.actionId;
  } else {
    errors.push(fieldError('/actionId', 'invalid_type', 'actionId must be a string.'));
  }
  if (parsed.value.value !== null && parsed.value.value !== undefined && !isPlainObject(parsed.value.value)) {
    errors.push(fieldError('/value', 'invalid_type', 'value must be a JSON object.'));
  }
  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  // The action id must be among the current view's actions, read under the message lock.
  if (!msg.card.actions.some((a) => a.id === actionId)) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/actionId', 'invalid', 'That is not an action of this card.')],
    });
  }

  const stateRecord = ctx.store.chat.cards.getState(msg.id);
  const handler = stateRecord ? ctx.store.chat.cards.get(stateRecord.cardType) : undefined;
  if (!stateRecord || !handler) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'No handler is registered for this card type.',
    });
  }
  // After the access checks and `/actionId`, before the handler runs, as on the server.
  const unwritable = unwritableRefusal(ctx, conv);
  if (unwritable) return unwritable;

  const result = handler.act(stateRecord.state, caller.userId, {
    actionId,
    value: parsed.value.value ?? null,
  });

  const viewer = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
  if (result.kind === 'unchanged') {
    return jsonResponse(messageForReader(ctx.store, conv, viewer, msg), 200, ctx.requestId);
  }
  if (result.kind === 'changed') {
    stateRecord.state = result.state;
    msg.card = result.view;
    ctx.store.chat.extras.recordCardChange(msg.id);
    const wireMsg = messageForReader(ctx.store, conv, viewer, msg);
    publishMessageUpdated(ctx.store, conv, wireMsg);
    return jsonResponse(wireMsg, 200, ctx.requestId);
  }
  if (result.kind === 'forbidden') {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (result.kind === 'conflict') {
    return errorResponse('conflict', ctx.requestId, { message: result.message });
  }
  return errorResponse('invalid_request', ctx.requestId, { errors: result.errors });
}
