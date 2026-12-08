import {
  isEligibleGroupMember,
  type MemberResponse,
  renderConversation,
  renderMember,
} from '../chatStore';
import { callMemberRemoved } from '../callsLifecycle';
import { joinCut } from '../chatHistoryVisibility';
import { appendSystemMessage } from '../chatSystemMessages';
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
import { archiveWhenRosterEmpty, unwritableRefusal } from './chatArchive';
import { type ExternalMemberAddition, resolveExternalGroupIds } from './chatExternal';
import { recordOwnerTransfer } from './chatRoles';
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
const LEAVE_BODY_KEYS = new Set(['transferTo']);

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
    const member = renderMember(ctx.store, m, auth.caller.orgId);
    if (!member) continue;
    rows.push({ member, sortName: member.displayName.toLowerCase() });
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
  let resolvedIds: string[] = [];
  let externalAdditions: ExternalMemberAddition[] = [];
  if (conv.isExternal) {
    // PR3b route 7: colleagues join in the caller's org; a contact org only through the host or an
    // org already in the group.
    externalAdditions = resolveExternalGroupIds(
      ctx.store,
      conv,
      caller.orgId,
      caller.userId,
      rawUserIds,
      '/userIds',
      domainErrors
    );
  } else {
    resolvedIds = resolveActiveOrgMemberIds(
      ctx.store,
      caller.orgId,
      caller.userId,
      rawUserIds,
      '/userIds',
      false,
      domainErrors
    );
  }
  if (domainErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: domainErrors });
  }
  const unwritable = unwritableRefusal(ctx, conv);
  if (unwritable) return unwritable;

  // W2-13: a newcomer's cut is read before the members_added message is written, so it sees that message.
  const cut = joinCut(conv);
  const addedIds: string[] = [];
  if (conv.isExternal) {
    for (const addition of externalAdditions) {
      conv.members.push({
        orgId: addition.orgId,
        userId: addition.userId,
        lastReadSeq: cut,
        joinedOrder: ctx.store.chat.nextOrder(),
        role: 'member',
        hiddenThroughSeq: cut,
      });
      addedIds.push(addition.userId);
    }
  } else {
    resolvedIds.sort();
    for (const uid of resolvedIds) {
      if (!ctx.store.chat.findMember(conv, caller.orgId, uid)) {
        conv.members.push({
          orgId: caller.orgId,
          userId: uid,
          lastReadSeq: cut,
          joinedOrder: ctx.store.chat.nextOrder(),
          role: 'member',
          hiddenThroughSeq: cut,
        });
        addedIds.push(uid);
      }
    }
  }

  if (addedIds.length > 0) {
    conv.updatedAt = ctx.store.nowIso();
    publishConversationEvent(ctx.store, conv, 'conversation.members_added', {
      conversationId: conv.id,
      userIds: addedIds,
    });
    if (conv.isExternal) {
      // PR3b route 7: one members_added system message naming only the users actually inserted.
      appendSystemMessage(ctx.store, conv, {
        type: 'members_added',
        actorId: caller.userId,
        userIds: [...addedIds].sort(),
      });
    }
  }

  const rendered = renderConversation(ctx.store, conv, caller.orgId, caller.userId);
  if (!rendered) return errorResponse('not_found', ctx.requestId);
  return jsonResponse(rendered, 200, ctx.requestId);
}

/** The leave body is optional. An empty body means no successor; otherwise it must be `{"transferTo"}`. */
async function parseLeaveBody(
  init: RequestInit,
  requestId: string
): Promise<{ ok: true; transferTo: string | null } | { ok: false; response: Response }> {
  const body = init.body;
  // Only a body with no bytes counts as absent, as on the server; whitespace is a JSON error.
  if (body === undefined || body === null || (typeof body === 'string' && body === '')) {
    return { ok: true, transferTo: null };
  }
  const parsed = await parseChatJsonBody(init, requestId);
  if (!parsed.ok) return parsed;
  if (!isPlainObject(parsed.value)) {
    return { ok: false, response: errorResponse('invalid_request', requestId, { message: 'The request body is not valid.' }) };
  }
  const errors = collectUnknownFields(parsed.value, LEAVE_BODY_KEYS);
  let transferTo: string | null = null;
  const raw = parsed.value.transferTo;
  if (raw !== undefined && raw !== null) {
    transferTo = typeof raw === 'string' ? parseUuid(raw) : null;
    if (transferTo === NIL_UUID) transferTo = null;
    if (!transferTo) errors.push(fieldError('/transferTo', 'invalid', 'transferTo must be a valid userId.'));
  }
  if (errors.length > 0) {
    return { ok: false, response: errorResponse('invalid_request', requestId, { errors }) };
  }
  return { ok: true, transferTo };
}

export async function handleLeaveConversation(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const convId = parseUuid(ctx.params.id ?? '');
  if (!convId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Use a valid UUID.')],
    });
  }

  const body = await parseLeaveBody(ctx.init, ctx.requestId);
  if (!body.ok) return body.response;

  const conv = requireConversationMember(ctx.store, convId, caller.orgId, caller.userId);
  if (!conv) return errorResponse('not_found', ctx.requestId);
  if (conv.kind !== 'channel') {
    return errorResponse('conflict', ctx.requestId, {
      message: 'Direct messages cannot be left.',
    });
  }

  const me = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
  if (!me) return errorResponse('not_found', ctx.requestId);
  if (body.transferTo !== null && me.role !== 'owner') {
    return errorResponse('permission_denied', ctx.requestId);
  }

  let successor: (typeof conv.members)[number] | null = null;
  if (me.role === 'owner') {
    if (body.transferTo === null) {
      const othersEligible = conv.members.some(
        (m) => m.userId !== caller.userId && isEligibleGroupMember(ctx.store, conv, m)
      );
      if (othersEligible) return errorResponse('owner_transfer_required', ctx.requestId);
    } else {
      const target = conv.members.find((m) => m.userId === body.transferTo);
      if (!target) return errorResponse('not_found', ctx.requestId);
      if (target.userId === caller.userId || !isEligibleGroupMember(ctx.store, conv, target)) {
        return errorResponse('conflict', ctx.requestId, { message: 'Ownership can only go to another active internal member.' });
      }
      successor = target;
      successor.role = 'owner';
    }
  }

  conv.members = conv.members.filter(
    (m) => !(m.orgId === caller.orgId && m.userId === caller.userId)
  );
  conv.updatedAt = ctx.store.nowIso();
  callMemberRemoved(ctx.store, conv, caller.orgId, caller.userId);
  // Same order as the server: the system message, then the audit row and the departure events.
  if (conv.isExternal) {
    appendSystemMessage(ctx.store, conv, {
      type: 'member_left',
      actorId: caller.userId,
      userIds: [caller.userId],
    });
  }
  ctx.store.audit(caller.orgId, 'conversation.member_left', 'conversation', conv.id);
  publishLeaveEvents(ctx.store, conv, caller.orgId, caller.userId);
  archiveWhenRosterEmpty(ctx.store, conv);
  if (successor) {
    recordOwnerTransfer(ctx.store, conv, caller.orgId, caller.userId, successor.userId, 'left');
  }

  return noContentResponse(ctx.requestId);
}
