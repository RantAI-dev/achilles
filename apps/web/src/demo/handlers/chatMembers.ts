import { type MemberResponse, renderConversation } from '../chatStore';
import {
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  noContentResponse,
  parseRawQuery,
  parseUuid,
} from '../http';
import { type RequestContext, resolveCaller } from './auth';
import { publishConversationEvent, publishLeaveEvents } from './chatEvents';
import {
  checkBodyLimit,
  decodeJsonCursor,
  encodeJsonCursor,
  isPlainObject,
  MAX_CHAT_BODY_BYTES,
  NIL_UUID,
  parseChatJsonBody,
  parseChatLimit,
  requireConversationMember,
  resolveActiveOrgMemberIds,
} from './chatShared';

const MAX_MEMBER_LIMIT = 200;
const MAX_ADD_MEMBERS_INPUT = 100;
const ADD_MEMBERS_KEYS = new Set(['userIds']);
const MEMBER_CURSOR_KEYS = new Set(['v', 'cid', 'name', 'uid']);

interface MemberCursor {
  v: 1;
  cid: string;
  name: string;
  uid: string;
}

function parseMemberCursor(raw: string, conversationId: string): MemberCursor | null {
  const obj = decodeJsonCursor(raw);
  if (!obj) return null;
  for (const k of Object.keys(obj)) {
    if (!MEMBER_CURSOR_KEYS.has(k)) return null;
  }
  if (obj.v !== 1) return null;
  if (typeof obj.cid !== 'string' || parseUuid(obj.cid) !== conversationId) return null;
  if (typeof obj.name !== 'string' || obj.name.includes('\u0000')) return null;
  if (typeof obj.uid !== 'string') return null;
  const uid = parseUuid(obj.uid);
  if (!uid || uid === NIL_UUID) return null;
  return { v: 1, cid: conversationId, name: obj.name, uid };
}

export function handleListMembers(ctx: RequestContext): Response {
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
  const limit = parseChatLimit(query, MAX_MEMBER_LIMIT, errors);

  let cursor: MemberCursor | null = null;
  if (query.invalidKeys.has('cursor')) {
    errors.push(fieldError('cursor', 'invalid', 'Use a valid cursor for this conversation.'));
  } else if (query.values.has('cursor')) {
    cursor = parseMemberCursor(query.values.get('cursor') ?? '', convId);
    if (!cursor) {
      errors.push(fieldError('cursor', 'invalid', 'Use a valid cursor for this conversation.'));
    }
  }
  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  interface MemberRow {
    member: MemberResponse;
    sortName: string;
  }

  const rows: MemberRow[] = [];
  for (const m of conv.members) {
    const user = ctx.store.users.get(m.userId);
    const mem = ctx.store.findMembership(m.orgId, m.userId);
    if (!user || !mem) continue;
    rows.push({
      member: {
        userId: user.id,
        displayName: user.displayName,
        isGuest: mem.role === 'guest',
        isExternal: m.orgId !== auth.caller.orgId,
        isActive: mem.deactivatedAt === null && user.status === 'active',
        lastReadSeq: m.lastReadSeq,
      },
      sortName: user.displayName.toLowerCase(),
    });
  }

  rows.sort((a, b) => {
    if (a.sortName !== b.sortName) return a.sortName < b.sortName ? -1 : 1;
    return a.member.userId < b.member.userId ? -1 : a.member.userId > b.member.userId ? 1 : 0;
  });

  const filtered = cursor
    ? rows.filter(
        (r) => r.sortName > cursor.name || (r.sortName === cursor.name && r.member.userId > cursor.uid)
      )
    : rows;

  const hasMore = filtered.length > limit;
  const pageRows = hasMore ? filtered.slice(0, limit) : filtered;
  const data = pageRows.map((r) => r.member);

  let nextCursor: string | null = null;
  if (hasMore && pageRows.length > 0) {
    const last = pageRows[pageRows.length - 1];
    nextCursor = encodeJsonCursor({
      v: 1,
      cid: convId,
      name: last.sortName,
      uid: last.member.userId,
    } satisfies MemberCursor);
  }

  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}

export async function handleAddMembers(ctx: RequestContext): Promise<Response> {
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
  if (convId === NIL_UUID) return errorResponse('not_found', ctx.requestId);
  if (caller.role === 'guest') return errorResponse('permission_denied', ctx.requestId);

  const conv = requireConversationMember(ctx.store, convId, caller.orgId, caller.userId);
  if (!conv) return errorResponse('not_found', ctx.requestId);
  if (conv.kind !== 'channel') {
    return errorResponse('conflict', ctx.requestId, { message: 'Members can only be added to channels.' });
  }

  const parsed = await parseChatJsonBody(ctx.init, ctx.requestId);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return errorResponse('invalid_request', ctx.requestId, {
      message: 'The request body is not valid.',
    });
  }

  const shapeErrors = collectUnknownFields(parsed.value, ADD_MEMBERS_KEYS);
  if (
    !('userIds' in parsed.value) ||
    !Array.isArray(parsed.value.userIds) ||
    parsed.value.userIds.some((id) => typeof id !== 'string')
  ) {
    shapeErrors.push(fieldError('/userIds', 'invalid_type', 'userIds must be an array of strings.'));
  }
  if (shapeErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  const rawUserIds = parsed.value.userIds as string[];
  if (rawUserIds.length === 0 || rawUserIds.length > MAX_ADD_MEMBERS_INPUT) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/userIds', 'invalid', 'Provide between 1 and 100 userIds.')],
    });
  }

  const domainErrors: FieldError[] = [];
  const resolvedIds = resolveActiveOrgMemberIds(
    ctx.store,
    caller.orgId,
    caller.userId,
    rawUserIds,
    '/userIds',
    false,
    domainErrors
  );
  if (domainErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: domainErrors });
  }

  resolvedIds.sort();
  const addedIds: string[] = [];
  for (const uid of resolvedIds) {
    if (!ctx.store.chat.findMember(conv, caller.orgId, uid)) {
      conv.members.push({
        orgId: caller.orgId,
        userId: uid,
        lastReadSeq: 0,
        joinedOrder: ctx.store.chat.nextOrder(),
      });
      addedIds.push(uid);
    }
  }

  if (addedIds.length > 0) {
    conv.updatedAt = ctx.store.nowIso();
    publishConversationEvent(ctx.store, conv, 'conversation.members_added', {
      conversationId: conv.id,
      userIds: addedIds,
    });
  }

  const rendered = renderConversation(ctx.store, conv, caller.orgId, caller.userId);
  if (!rendered) return errorResponse('not_found', ctx.requestId);
  return jsonResponse(rendered, 200, ctx.requestId);
}

export function handleLeaveConversation(ctx: RequestContext): Response {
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
  if (conv.kind !== 'channel') {
    return errorResponse('conflict', ctx.requestId, {
      message: 'Direct messages cannot be left.',
    });
  }

  conv.members = conv.members.filter(
    (m) => !(m.orgId === caller.orgId && m.userId === caller.userId)
  );
  conv.updatedAt = ctx.store.nowIso();
  ctx.store.audit(caller.orgId, 'conversation.member_left', 'conversation', conv.id);
  publishLeaveEvents(ctx.store, conv, caller.orgId, caller.userId);

  return noContentResponse(ctx.requestId);
}
