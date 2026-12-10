import {
  type ConversationMemberRecord,
  type ConversationRecord,
  extDmKey,
  orgDmKey,
  renderConversation,
} from '../chatStore';
import {
  charLength,
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  hasControlChars,
  jsonResponse,
  parseRawQuery,
  parseUuid,
  trimWhitespace,
} from '../http';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { publishConversationCreated } from './chatEvents';
import { IDEMPOTENCY_KEY_MESSAGE, isValidIdempotencyKey } from './chatIdempotencyKey';
import { stableJsonString } from '../chatStoreCards';
import {
  resolveExternalCreatorIds,
  type ExternalMemberAddition,
} from './chatExternal';
import {
  decodeJsonCursor,
  encodeJsonCursor,
  findAcceptedExternalPeerOrg,
  isActiveOrgMember,
  isPlainObject,
  NIL_UUID,
  parseChatJsonBody,
  parseChatLimit,
  requireConversationMember,
  resolveActiveOrgMemberIds,
} from './chatShared';
import { randomUuid } from '../../lib/randomUuid';

const MAX_CONVERSATION_LIMIT = 200;
const MAX_CHANNEL_NAME_LEN = 80;
const MAX_DESCRIPTION_LEN = 500;
const MAX_CHANNEL_MEMBERS_INPUT = 499;

const CHANNEL_KEYS = new Set(['kind', 'name', 'description', 'memberIds', 'isExternal']);
const DM_KEYS = new Set(['kind', 'userId']);
const CONV_CURSOR_KEYS = new Set(['v', 'lmo', 'co', 'id']);

interface ConversationCursor {
  v: 1;
  lmo: number | null;
  co: number;
  id: string;
}

function parseConversationCursor(raw: string): ConversationCursor | null {
  const obj = decodeJsonCursor(raw);
  if (!obj) return null;
  for (const k of Object.keys(obj)) {
    if (!CONV_CURSOR_KEYS.has(k)) return null;
  }
  if (obj.v !== 1) return null;
  if (obj.lmo !== null && (typeof obj.lmo !== 'number' || !Number.isSafeInteger(obj.lmo) || obj.lmo < 0)) {
    return null;
  }
  if (typeof obj.co !== 'number' || !Number.isSafeInteger(obj.co) || obj.co < 0) return null;
  if (typeof obj.id !== 'string') return null;
  const id = parseUuid(obj.id);
  if (!id || id === NIL_UUID) return null;
  return { v: 1, lmo: obj.lmo as number | null, co: obj.co, id };
}

function compareConversationsDesc(a: ConversationRecord, b: ConversationRecord): number {
  if (a.lastMessageOrder !== null && b.lastMessageOrder !== null) {
    if (a.lastMessageOrder !== b.lastMessageOrder) {
      return b.lastMessageOrder - a.lastMessageOrder;
    }
  } else if (a.lastMessageOrder !== null) {
    return -1;
  } else if (b.lastMessageOrder !== null) {
    return 1;
  }
  if (a.createdOrder !== b.createdOrder) {
    return b.createdOrder - a.createdOrder;
  }
  return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
}

function isAfterConversationCursor(conv: ConversationRecord, cur: ConversationCursor): boolean {
  if (cur.lmo !== null) {
    if (conv.lastMessageOrder === null) return true;
    if (conv.lastMessageOrder !== cur.lmo) return conv.lastMessageOrder < cur.lmo;
  } else {
    if (conv.lastMessageOrder !== null) return false;
  }
  if (conv.createdOrder !== cur.co) return conv.createdOrder < cur.co;
  return conv.id < cur.id;
}

export function handleListConversations(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const query = parseRawQuery(ctx.rawQuery);
  const errors: FieldError[] = [];
  const limit = parseChatLimit(query, MAX_CONVERSATION_LIMIT, errors);

  let cursor: ConversationCursor | null = null;
  if (query.invalidKeys.has('cursor')) {
    errors.push(fieldError('cursor', 'invalid', 'Use the nextCursor of a previous page.'));
  } else if (query.values.has('cursor')) {
    cursor = parseConversationCursor(query.values.get('cursor') ?? '');
    if (!cursor) {
      errors.push(fieldError('cursor', 'invalid', 'Use the nextCursor of a previous page.'));
    }
  }
  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  let visible = [...ctx.store.chat.conversations.values()].filter(
    (c) => ctx.store.chat.findMember(c, caller.orgId, caller.userId) !== undefined
  );
  if (cursor) {
    visible = visible.filter((c) => isAfterConversationCursor(c, cursor));
  }
  visible.sort(compareConversationsDesc);

  const hasMore = visible.length > limit;
  const pageRows = hasMore ? visible.slice(0, limit) : visible;
  const data = pageRows
    .map((c) => renderConversation(ctx.store, c, caller.orgId, caller.userId))
    .filter((c): c is NonNullable<typeof c> => c !== null);

  let nextCursor: string | null = null;
  if (hasMore && pageRows.length > 0) {
    const last = pageRows[pageRows.length - 1];
    nextCursor = encodeJsonCursor({
      v: 1,
      lmo: last.lastMessageOrder,
      co: last.createdOrder,
      id: last.id,
    } satisfies ConversationCursor);
  }

  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}

function extractDmUserId(
  obj: Record<string, unknown>
): { ok: true; rawUserId: string } | { ok: false; error: FieldError } {
  for (const key of Object.keys(obj)) {
    if (!DM_KEYS.has(key)) {
      return { ok: false, error: fieldError(`/${key}`, 'unknown_field', 'Unknown request field.') };
    }
  }
  if (typeof obj.userId !== 'string') {
    return { ok: false, error: fieldError('/userId', 'required', 'Provide userId as a UUID string.') };
  }
  return { ok: true, rawUserId: obj.userId };
}

function parseDmTarget(
  rawUserId: string,
  callerId: string
): { ok: true; targetId: string } | { ok: false; error: FieldError } {
  const targetId = parseUuid(rawUserId);
  if (!targetId) {
    return { ok: false, error: fieldError('/userId', 'invalid', 'Use a valid userId.') };
  }
  if (targetId === callerId) {
    return { ok: false, error: fieldError('/userId', 'invalid', 'Cannot start a direct message with yourself.') };
  }
  return { ok: true, targetId };
}

function handleCreateChannel(ctx: RequestContext, caller: CallerContext, obj: Record<string, unknown>): Response {
  if (caller.role === 'guest') {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const shapeErrors = collectUnknownFields(obj, CHANNEL_KEYS);
  if (!('name' in obj)) {
    shapeErrors.push(fieldError('/name', 'required', 'Name is required.'));
  } else if (typeof obj.name !== 'string') {
    shapeErrors.push(fieldError('/name', 'invalid_type', 'Name must be a string.'));
  }
  if ('description' in obj && obj.description !== null && typeof obj.description !== 'string') {
    shapeErrors.push(fieldError('/description', 'invalid_type', 'Description must be a string.'));
  }
  if ('memberIds' in obj && obj.memberIds !== null) {
    if (!Array.isArray(obj.memberIds) || obj.memberIds.some((id) => typeof id !== 'string')) {
      shapeErrors.push(fieldError('/memberIds', 'invalid_type', 'memberIds must be an array of strings.'));
    }
  }
  let isExternal = false;
  if ('isExternal' in obj && obj.isExternal !== null && obj.isExternal !== undefined) {
    if (typeof obj.isExternal !== 'boolean') {
      shapeErrors.push(fieldError('/isExternal', 'invalid_type', 'isExternal must be a boolean.'));
    } else {
      isExternal = obj.isExternal;
    }
  }
  if (shapeErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  const errors: FieldError[] = [];
  const name = trimWhitespace(obj.name as string);
  if (name.length === 0 || charLength(name) > MAX_CHANNEL_NAME_LEN || hasControlChars(name)) {
    errors.push(fieldError('/name', 'invalid', 'Use 1 to 80 characters without control characters.'));
  }

  // Optional (W3-32): absent keeps today's behaviour; a malformed key is a field error.
  const rawRequestKey = new Headers(ctx.init.headers).get('idempotency-key');
  let requestKey: string | null = null;
  if (rawRequestKey !== null) {
    if (isValidIdempotencyKey(rawRequestKey)) {
      requestKey = rawRequestKey;
    } else {
      errors.push(fieldError('Idempotency-Key', 'invalid', IDEMPOTENCY_KEY_MESSAGE));
    }
  }

  const rawDescription = (obj.description as string | null | undefined) ?? '';
  const description = trimWhitespace(rawDescription);
  if (charLength(description) > MAX_DESCRIPTION_LEN || hasControlChars(description)) {
    errors.push(fieldError('/description', 'invalid', 'Use at most 500 characters without control characters.'));
  }

  const rawMemberIds = (obj.memberIds as string[] | null | undefined) ?? [];
  let resolvedMembers: string[] = [];
  let externalMembers: ExternalMemberAddition[] = [];
  if (rawMemberIds.length > MAX_CHANNEL_MEMBERS_INPUT) {
    errors.push(fieldError('/memberIds', 'too_many', 'Provide at most 499 memberIds.'));
  } else if (isExternal) {
    // PR3b route 2: colleagues join in the caller's org, accepted contacts in their own org.
    externalMembers = resolveExternalCreatorIds(
      ctx.store,
      caller.orgId,
      caller.userId,
      rawMemberIds,
      '/memberIds',
      errors
    );
  } else {
    resolvedMembers = resolveActiveOrgMemberIds(
      ctx.store,
      caller.orgId,
      caller.userId,
      rawMemberIds,
      '/memberIds',
      true,
      errors
    );
  }

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  // The request as sent, canonical: a repeat of the key must carry the same body (W3-32).
  const requestBody = stableJsonString({
    name,
    description,
    isExternal,
    memberIds: [...new Set(rawMemberIds.map((raw) => parseUuid(raw) ?? raw))].sort(),
  });
  // A repeat of a key this creator already used returns the first channel and writes nothing.
  if (requestKey !== null) {
    const firstRecord = ctx.store.chat.getChannelByRequestKey(caller.orgId, caller.userId, requestKey);
    if (firstRecord !== undefined) {
      if (firstRecord.requestBody !== requestBody) {
        return errorResponse('conflict', ctx.requestId, {
          message: 'Idempotency-Key was already used for a different request.',
        });
      }
      // A replay never creates a second channel: a channel the caller no longer sees is 404.
      const first = ctx.store.chat.conversations.get(firstRecord.conversationId);
      const rendered = first
        ? renderConversation(ctx.store, first, caller.orgId, caller.userId)
        : null;
      if (rendered === null) return errorResponse('not_found', ctx.requestId);
      return jsonResponse(rendered, 201, ctx.requestId);
    }
  }

  const now = ctx.store.nowIso();
  const roster: Array<Omit<ConversationMemberRecord, 'role'>> = isExternal
    ? [
        {
          orgId: caller.orgId,
          userId: caller.userId,
          lastReadSeq: 0,
          hiddenThroughSeq: 0,
          joinedOrder: ctx.store.chat.nextOrder(),
        },
        ...externalMembers.map((addition) => ({
          orgId: addition.orgId,
          userId: addition.userId,
          lastReadSeq: 0,
          hiddenThroughSeq: 0,
          joinedOrder: ctx.store.chat.nextOrder(),
        })),
      ]
    : [caller.userId, ...resolvedMembers].sort().map((userId) => ({
        orgId: caller.orgId,
        userId,
        lastReadSeq: 0,
        hiddenThroughSeq: 0,
        joinedOrder: ctx.store.chat.nextOrder(),
      }));
  const conv: ConversationRecord = {
    id: randomUuid(),
    orgId: caller.orgId,
    kind: 'channel',
    isExternal,
    name,
    description,
    dmKey: null,
    createdBy: caller.userId,
    lastSeq: 0,
    lastMessageAt: null,
    lastMessageOrder: null,
    createdAt: now,
    createdOrder: ctx.store.chat.nextOrder(),
    updatedAt: now,
    archivedAt: null,
    archivedBy: null,
    archivedOrder: null,
    dissolvedAt: null,
    dissolvedBy: null,
    dissolvedOrder: null,
    historyVisibleToNewMembers: true,
    members: roster.map((m): ConversationMemberRecord => ({
      ...m,
      role: m.userId === caller.userId ? 'owner' : 'member',
    })),
  };

  ctx.store.chat.conversations.set(conv.id, conv);
  ctx.store.chat.messagesByConversation.set(conv.id, []);
  if (requestKey !== null) {
    ctx.store.chat.setChannelByRequestKey(caller.orgId, caller.userId, requestKey, {
      conversationId: conv.id,
      requestBody,
    });
  }
  publishConversationCreated(ctx.store, conv);

  return jsonResponse(renderConversation(ctx.store, conv, caller.orgId, caller.userId), 201, ctx.requestId);
}

function handleCreateDm(ctx: RequestContext, caller: CallerContext, obj: Record<string, unknown>): Response {
  const extracted = extractDmUserId(obj);
  if (!extracted.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [extracted.error] });
  }
  const target = parseDmTarget(extracted.rawUserId, caller.userId);
  if (!target.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [target.error] });
  }
  const targetId = target.targetId;
  if (targetId === NIL_UUID) {
    return errorResponse('not_found', ctx.requestId);
  }

  const targetRole = isActiveOrgMember(ctx.store, caller.orgId, targetId);
  if (!targetRole) {
    return errorResponse('not_found', ctx.requestId);
  }

  if (caller.role === 'guest') {
    if (targetRole === 'guest') {
      return errorResponse('not_found', ctx.requestId);
    }
    const sharesConversation = [...ctx.store.chat.conversations.values()].some(
      (c) =>
        ctx.store.chat.findMember(c, caller.orgId, caller.userId) !== undefined &&
        ctx.store.chat.findMember(c, caller.orgId, targetId) !== undefined
    );
    if (!sharesConversation) {
      return errorResponse('not_found', ctx.requestId);
    }
  }

  const dmKey = orgDmKey(caller.orgId, caller.userId, targetId);
  const existingId = ctx.store.chat.conversationsByDmKey.get(dmKey);
  if (existingId) {
    const existing = ctx.store.chat.conversations.get(existingId);
    const rendered = existing ? renderConversation(ctx.store, existing, caller.orgId, caller.userId) : null;
    if (!rendered) return errorResponse('not_found', ctx.requestId);
    return jsonResponse(rendered, 200, ctx.requestId);
  }

  const pair = [caller.userId, targetId].sort();
  const now = ctx.store.nowIso();
  const conv: ConversationRecord = {
    id: randomUuid(),
    orgId: caller.orgId,
    kind: 'dm',
    isExternal: false,
    name: null,
    description: '',
    dmKey,
    createdBy: caller.userId,
    lastSeq: 0,
    lastMessageAt: null,
    lastMessageOrder: null,
    createdAt: now,
    createdOrder: ctx.store.chat.nextOrder(),
    updatedAt: now,
    archivedAt: null,
    archivedBy: null,
    archivedOrder: null,
    dissolvedAt: null,
    dissolvedBy: null,
    dissolvedOrder: null,
    historyVisibleToNewMembers: true,
    members: pair.map((userId): ConversationMemberRecord => ({
      orgId: caller.orgId,
      userId,
      lastReadSeq: 0,
      hiddenThroughSeq: 0,
      joinedOrder: ctx.store.chat.nextOrder(),
      role: 'member',
    })),
  };

  ctx.store.chat.conversations.set(conv.id, conv);
  ctx.store.chat.conversationsByDmKey.set(dmKey, conv.id);
  ctx.store.chat.messagesByConversation.set(conv.id, []);
  publishConversationCreated(ctx.store, conv);

  return jsonResponse(renderConversation(ctx.store, conv, caller.orgId, caller.userId), 201, ctx.requestId);
}

function handleCreateExtDm(ctx: RequestContext, caller: CallerContext, obj: Record<string, unknown>): Response {
  if (caller.role === 'guest') {
    return errorResponse('permission_denied', ctx.requestId);
  }
  const extracted = extractDmUserId(obj);
  if (!extracted.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [extracted.error] });
  }
  const target = parseDmTarget(extracted.rawUserId, caller.userId);
  if (!target.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [target.error] });
  }
  const targetId = target.targetId;
  if (targetId === NIL_UUID) {
    return errorResponse('not_found', ctx.requestId);
  }

  const targetOrgId = findAcceptedExternalPeerOrg(ctx.store, caller.orgId, caller.userId, targetId);
  if (!targetOrgId) {
    return errorResponse('not_found', ctx.requestId);
  }

  const dmKey = extDmKey(caller.orgId, caller.userId, targetOrgId, targetId);
  const existingId = ctx.store.chat.conversationsByDmKey.get(dmKey);
  if (existingId) {
    const existing = ctx.store.chat.conversations.get(existingId);
    const rendered = existing ? renderConversation(ctx.store, existing, caller.orgId, caller.userId) : null;
    if (!rendered) return errorResponse('not_found', ctx.requestId);
    return jsonResponse(rendered, 200, ctx.requestId);
  }

  const pair = [
    { orgId: caller.orgId, userId: caller.userId },
    { orgId: targetOrgId, userId: targetId },
  ].sort((a, b) =>
    a.orgId !== b.orgId ? (a.orgId < b.orgId ? -1 : 1) : a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0
  );
  const now = ctx.store.nowIso();
  const conv: ConversationRecord = {
    id: randomUuid(),
    orgId: null,
    kind: 'ext_dm',
    isExternal: true,
    name: null,
    description: '',
    dmKey,
    createdBy: caller.userId,
    lastSeq: 0,
    lastMessageAt: null,
    lastMessageOrder: null,
    createdAt: now,
    createdOrder: ctx.store.chat.nextOrder(),
    updatedAt: now,
    archivedAt: null,
    archivedBy: null,
    archivedOrder: null,
    dissolvedAt: null,
    dissolvedBy: null,
    dissolvedOrder: null,
    historyVisibleToNewMembers: true,
    members: pair.map((p): ConversationMemberRecord => ({
      orgId: p.orgId,
      userId: p.userId,
      lastReadSeq: 0,
      hiddenThroughSeq: 0,
      joinedOrder: ctx.store.chat.nextOrder(),
      role: 'member',
    })),
  };

  ctx.store.chat.conversations.set(conv.id, conv);
  ctx.store.chat.conversationsByDmKey.set(dmKey, conv.id);
  ctx.store.chat.messagesByConversation.set(conv.id, []);
  publishConversationCreated(ctx.store, conv);

  return jsonResponse(renderConversation(ctx.store, conv, caller.orgId, caller.userId), 201, ctx.requestId);
}

export async function handleCreateConversation(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const parsed = await parseChatJsonBody(ctx.init, ctx.requestId);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/kind', 'invalid', 'Request body must be a JSON object.')],
    });
  }

  const kind = parsed.value.kind;
  if (kind === 'channel') return handleCreateChannel(ctx, auth.caller, parsed.value);
  if (kind === 'dm') return handleCreateDm(ctx, auth.caller, parsed.value);
  if (kind === 'ext_dm') return handleCreateExtDm(ctx, auth.caller, parsed.value);

  return errorResponse('invalid_request', ctx.requestId, {
    errors: [fieldError('/kind', 'invalid', 'kind must be channel, dm, or ext_dm.')],
  });
}

export function handleGetConversation(ctx: RequestContext): Response {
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

  const rendered = renderConversation(ctx.store, conv, auth.caller.orgId, auth.caller.userId);
  if (!rendered) return errorResponse('not_found', ctx.requestId);
  return jsonResponse(rendered, 200, ctx.requestId);
}
