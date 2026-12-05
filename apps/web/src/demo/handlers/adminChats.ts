// The admin Chats routes (W2-11, docs/chat.md "W2-11 additions"): the list of orphaned, archived and
// dissolved channels, restore of a dissolved channel, and assign-owner. The server's rules live in
// crates/achilles-message/src/service/admin_list.rs, admin_chats.rs and admin_query.rs.
import {
  type ConversationMemberRecord,
  type ConversationRecord,
  isEligibleGroupMember,
} from '../chatStore';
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
import type { DemoStore } from '../store';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { hasEligibleMember, isOrgAdmin, parseNoFieldsBody } from './chatArchive';
import { publishConversationEvent, publishOwnerTransferred } from './chatEvents';
import {
  decodeJsonCursor,
  encodeJsonCursor,
  isPlainObject,
  NIL_UUID,
  parseChatJsonBody,
  parseChatLimit,
} from './chatShared';

type AdminChatState = 'orphaned' | 'archived' | 'dissolved';
const STATES: readonly AdminChatState[] = ['orphaned', 'archived', 'dissolved'];
const MAX_ADMIN_CHAT_LIMIT = 200;
const ASSIGN_OWNER_BODY_KEYS: ReadonlySet<string> = new Set(['userId']);

/** The keyset position of a page: the sort order of its last row and that row's id. */
interface AdminChatCursor {
  order: number;
  id: string;
}

/** One row of `GET /v1/admin/conversations`: metadata only, never a body, preview or description. */
interface AdminChatRow {
  id: string;
  name: string | null;
  state: AdminChatState;
  memberCount: number;
  ownerId: string | null;
  isOrphaned: boolean;
  createdBy: string;
  createdAt: string;
  archivedAt: string | null;
  archivedBy: string | null;
  dissolvedAt: string | null;
  dissolvedBy: string | null;
}

function parseState(raw: string | undefined): AdminChatState | null {
  return STATES.find((state) => state === raw) ?? null;
}

/** The sort order of a row within its state: newest first, by the time the state began. */
function orderIn(conv: ConversationRecord, state: AdminChatState): number {
  if (state === 'orphaned') return conv.createdOrder;
  if (state === 'archived') return conv.archivedOrder ?? 0;
  return conv.dissolvedOrder ?? 0;
}

function inState(store: DemoStore, conv: ConversationRecord, state: AdminChatState): boolean {
  if (state === 'orphaned') return conv.dissolvedAt === null && !hasEligibleMember(store, conv);
  if (state === 'archived') return conv.archivedAt !== null && conv.dissolvedAt === null;
  return conv.dissolvedAt !== null;
}

/** Whether `conv` sorts after the cursor, so it belongs on a later page. */
function isAfterCursor(conv: ConversationRecord, state: AdminChatState, cursor: AdminChatCursor): boolean {
  const order = orderIn(conv, state);
  return order < cursor.order || (order === cursor.order && conv.id < cursor.id);
}

function parseAdminCursor(raw: string, state: AdminChatState): AdminChatCursor | null {
  const payload = decodeJsonCursor(raw);
  if (!payload || payload.v !== 1 || payload.s !== state) return null;
  if (typeof payload.o !== 'number' || !Number.isSafeInteger(payload.o)) return null;
  if (typeof payload.id !== 'string' || parseUuid(payload.id) === null || payload.id === NIL_UUID) return null;
  return { order: payload.o, id: payload.id };
}

function toAdminRow(store: DemoStore, conv: ConversationRecord, state: AdminChatState): AdminChatRow {
  return {
    id: conv.id,
    name: conv.name,
    state,
    memberCount: conv.members.length,
    ownerId: conv.members.find((m) => m.role === 'owner')?.userId ?? null,
    isOrphaned: !hasEligibleMember(store, conv),
    createdBy: conv.createdBy,
    createdAt: conv.createdAt,
    archivedAt: conv.archivedAt,
    archivedBy: conv.archivedBy,
    dissolvedAt: conv.dissolvedAt,
    dissolvedBy: conv.dissolvedBy,
  };
}

/** A channel of the caller's own org, or null. A DM, another org's channel and an unknown id look the same. */
function loadAdminChannel(store: DemoStore, caller: CallerContext, convId: string): ConversationRecord | null {
  if (convId === NIL_UUID) return null;
  const conv = store.chat.conversations.get(convId);
  if (!conv || conv.kind !== 'channel' || conv.orgId !== caller.orgId) return null;
  return conv;
}

export function handleListAdminConversations(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  // The query is parsed before the role check, as /v1/admin/users does.
  const query = parseRawQuery(ctx.rawQuery);
  const errors: FieldError[] = [];
  const rawState = query.invalidKeys.has('state') ? undefined : query.values.get('state');
  const state = parseState(rawState);
  if (state === null) {
    errors.push(fieldError('state', 'invalid', 'Use state=orphaned, archived or dissolved.'));
  }
  const limit = parseChatLimit(query, MAX_ADMIN_CHAT_LIMIT, errors);

  // A cursor belongs to the state it came from; with no valid state there is nothing to check it against.
  let cursor: AdminChatCursor | null = null;
  if (query.invalidKeys.has('cursor')) {
    errors.push(fieldError('cursor', 'invalid', 'Use the nextCursor of a previous page of this state.'));
  } else if (state !== null && query.values.has('cursor')) {
    cursor = parseAdminCursor(query.values.get('cursor') ?? '', state);
    if (!cursor) {
      errors.push(fieldError('cursor', 'invalid', 'Use the nextCursor of a previous page of this state.'));
    }
  }
  if (errors.length > 0 || state === null) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }
  if (!isOrgAdmin(caller)) return errorResponse('permission_denied', ctx.requestId);

  const matching = [...ctx.store.chat.conversations.values()]
    .filter((c) => c.kind === 'channel' && c.orgId === caller.orgId && inState(ctx.store, c, state))
    .sort((a, b) => orderIn(b, state) - orderIn(a, state) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const remaining = cursor ? matching.filter((c) => isAfterCursor(c, state, cursor)) : matching;

  const hasMore = remaining.length > limit;
  const pageRows = remaining.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && last ? encodeJsonCursor({ v: 1, s: state, o: orderIn(last, state), id: last.id }) : null;

  return jsonResponse(
    { data: pageRows.map((c) => toAdminRow(ctx.store, c, state)), nextCursor },
    200,
    ctx.requestId
  );
}

export async function handleRestoreConversation(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const convId = parseUuid(ctx.params.id ?? '');
  if (!convId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Use a valid UUID.')],
    });
  }
  const body = await parseNoFieldsBody(ctx.init, ctx.requestId);
  if (!body.ok) return body.response;

  if (!isOrgAdmin(caller)) return errorResponse('permission_denied', ctx.requestId);
  const conv = loadAdminChannel(ctx.store, caller, convId);
  if (!conv) return errorResponse('not_found', ctx.requestId);

  // A channel that is not dissolved is a no-op: no write, no audit.
  if (conv.dissolvedAt === null) return noContentResponse(ctx.requestId);

  // It comes back archived (the dissolve kept that) with an empty roster, so nobody is a member yet.
  conv.dissolvedAt = null;
  conv.dissolvedBy = null;
  conv.dissolvedOrder = null;
  conv.updatedAt = ctx.store.nowIso();
  ctx.store.audit(caller.orgId, 'conversation.restored', 'conversation', conv.id);
  return noContentResponse(ctx.requestId);
}

function eligibleOwnerExists(store: DemoStore, conv: ConversationRecord): boolean {
  return conv.members.some((m) => m.role === 'owner' && isEligibleGroupMember(store, conv, m));
}

export async function handleAssignOwner(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const convId = parseUuid(ctx.params.id ?? '');
  const parsed = await parseChatJsonBody(ctx.init, ctx.requestId);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'The request body is not valid.' });
  }

  const shapeErrors: FieldError[] = [];
  if (!convId) shapeErrors.push(fieldError('id', 'invalid_format', 'Use a valid UUID.'));
  shapeErrors.push(...collectUnknownFields(parsed.value, ASSIGN_OWNER_BODY_KEYS));
  const rawUserId = parsed.value.userId;
  const targetId = typeof rawUserId === 'string' ? parseUuid(rawUserId) : null;
  if (targetId === null || targetId === NIL_UUID) {
    shapeErrors.push(fieldError('/userId', 'invalid', 'Must be a valid user id.'));
  }
  if (shapeErrors.length > 0 || !convId || !targetId) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  if (!isOrgAdmin(caller)) return errorResponse('permission_denied', ctx.requestId);
  const conv = loadAdminChannel(ctx.store, caller, convId);
  if (!conv) return errorResponse('not_found', ctx.requestId);

  if (conv.dissolvedAt !== null) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'This group is dissolved. Restore it before assigning an owner.',
    });
  }
  const membership = ctx.store.findMembership(caller.orgId, targetId);
  const user = ctx.store.users.get(targetId);
  if (!membership || !user) return errorResponse('not_found', ctx.requestId);

  const target = conv.members.find((m) => m.userId === targetId);
  if (target?.role === 'owner') return noContentResponse(ctx.requestId);
  if (eligibleOwnerExists(ctx.store, conv)) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'This group already has an owner who can run it.',
    });
  }
  // A roster row in a guest org (a user in both orgs who joined from there) never holds a role.
  const externalRow = target !== undefined && target.orgId !== conv.orgId;
  if (membership.role === 'guest' || membership.deactivatedAt !== null || user.status !== 'active' || externalRow) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'Only an active internal member can be assigned owner.',
    });
  }

  // The previous owner becomes a member first, then the target takes the role.
  const previous = conv.members.find((m) => m.role === 'owner');
  if (previous) previous.role = 'member';
  const addedToRoster = target === undefined;
  if (target) {
    target.role = 'owner';
  } else {
    const row: ConversationMemberRecord = {
      orgId: caller.orgId,
      userId: targetId,
      lastReadSeq: conv.lastSeq,
      joinedOrder: ctx.store.chat.nextOrder(),
      role: 'owner',
      // W2-13: the owner's newcomer row is never cut; turning the setting on would uncut everyone else.
      hiddenThroughSeq: 0,
    };
    conv.members.push(row);
  }
  // No `updatedAt`: like the server, assigning an owner writes roster rows only, not the conversation row.
  ctx.store.audit(caller.orgId, 'conversation.owner_assigned', 'conversation', conv.id);
  if (addedToRoster) {
    publishConversationEvent(ctx.store, conv, 'conversation.members_added', {
      conversationId: conv.id,
      userIds: [targetId],
    });
  }
  publishOwnerTransferred(ctx.store, conv, previous?.userId ?? null, targetId, 'assigned');
  return noContentResponse(ctx.requestId);
}
