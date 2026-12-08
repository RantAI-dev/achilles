import {
  type ConversationMemberRecord,
  type ConversationRecord,
  type GroupRole,
  isEligibleGroupMember,
  renderMember,
} from '../chatStore';
import {
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  noContentResponse,
  parseUuid,
} from '../http';
import { callMemberRemoved } from '../callsLifecycle';
import { appendSystemMessage } from '../chatSystemMessages';
import type { DemoStore } from '../store';
import { type RequestContext, resolveCaller } from './auth';
import { publishLeaveEvents, publishMemberRoleChanged, publishOwnerTransferred } from './chatEvents';
import { isPlainObject, NIL_UUID, parseChatJsonBody, requireConversationMember } from './chatShared';

const ROLE_BODY_KEYS = new Set(['role']);
const TRANSFER_BODY_KEYS = new Set(['userId']);

/** Records an ownership move: the audit row and the event for the remaining members. */
export function recordOwnerTransfer(
  store: DemoStore,
  conv: ConversationRecord,
  actorOrgId: string,
  fromUserId: string,
  toUserId: string,
  reason: 'manual' | 'left' | 'deactivated'
): void {
  store.audit(actorOrgId, 'conversation.owner_transferred', 'conversation', conv.id);
  publishOwnerTransferred(store, conv, fromUserId, toUserId, reason);
}

/** The eligible admin with the earliest joined order, else the earliest eligible member. */
function pickSuccessor(
  store: DemoStore,
  conv: ConversationRecord,
  excludeUserId: string
): ConversationMemberRecord | undefined {
  const eligible = conv.members.filter(
    (m) => m.userId !== excludeUserId && isEligibleGroupMember(store, conv, m)
  );
  return eligible.find((m) => m.role === 'admin') ?? eligible[0];
}

/**
 * Runs when an org membership is deactivated: every channel the user owns passes to the
 * successor. The deactivated owner becomes a member. Nobody eligible leaves the channel ownerless.
 */
export function handOverOwnedChannels(store: DemoStore, orgId: string, deactivatedUserId: string): void {
  for (const conv of store.chat.conversations.values()) {
    if (conv.kind !== 'channel') continue;
    // Only the deactivated org's membership counts: the same user may own channels in another org.
    const owner = conv.members.find(
      (m) => m.orgId === orgId && m.userId === deactivatedUserId && m.role === 'owner'
    );
    if (!owner) continue;
    owner.role = 'member';
    const successor = pickSuccessor(store, conv, deactivatedUserId);
    if (!successor) continue;
    successor.role = 'owner';
    recordOwnerTransfer(store, conv, orgId, deactivatedUserId, successor.userId, 'deactivated');
  }
}

function invalidIds(convId: string | null, targetId: string | null, requestId: string, field: string): Response | null {
  const errors: FieldError[] = [];
  if (!convId) errors.push(fieldError('id', 'invalid_format', 'Use a valid UUID.'));
  if (!targetId) errors.push(fieldError(field, 'invalid_format', 'Use a valid UUID.'));
  return errors.length > 0 ? errorResponse('invalid_request', requestId, { errors }) : null;
}

export function handleRemoveMember(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const convId = parseUuid(ctx.params.id ?? '');
  const targetId = parseUuid(ctx.params.userId ?? '');
  const idError = invalidIds(convId, targetId, ctx.requestId, 'userId');
  if (idError) return idError;

  const conv = requireConversationMember(ctx.store, convId as string, caller.orgId, caller.userId);
  if (!conv) return errorResponse('not_found', ctx.requestId);
  if (conv.kind !== 'channel') {
    return errorResponse('conflict', ctx.requestId, { message: 'Members can only be removed from channels.' });
  }

  const me = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
  if (!me) return errorResponse('not_found', ctx.requestId);
  // Guest-org members never hold a group role, so their own org's owner or admin, acting from a
  // session in that org, may take them out of a group another org hosts (docs/chat.md).
  const guestOrgAdmin =
    conv.isExternal && conv.orgId !== caller.orgId && (caller.role === 'owner' || caller.role === 'admin');
  if (me.role !== 'owner' && me.role !== 'admin' && !guestOrgAdmin) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const target = conv.members.find((m) => m.userId === targetId);
  if (!target) return errorResponse('not_found', ctx.requestId);
  if (target.userId === caller.userId) {
    return errorResponse('conflict', ctx.requestId, { message: 'Use leave to remove yourself.' });
  }
  const byRole = me.role === 'owner' || (me.role === 'admin' && target.role === 'member');
  if (!byRole && !(guestOrgAdmin && target.orgId === caller.orgId)) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  conv.members = conv.members.filter((m) => m !== target);
  conv.updatedAt = ctx.store.nowIso();
  callMemberRemoved(ctx.store, conv, target.orgId, target.userId);
  if (conv.isExternal) {
    appendSystemMessage(ctx.store, conv, {
      type: 'member_removed',
      actorId: caller.userId,
      userIds: [target.userId],
    });
  }
  ctx.store.audit(caller.orgId, 'conversation.member_removed', 'conversation', conv.id);
  publishLeaveEvents(ctx.store, conv, target.orgId, target.userId, 'removed');

  return noContentResponse(ctx.requestId);
}

export async function handleChangeMemberRole(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const convId = parseUuid(ctx.params.id ?? '');
  const targetId = parseUuid(ctx.params.userId ?? '');
  const idError = invalidIds(convId, targetId, ctx.requestId, 'userId');
  if (idError) return idError;

  const parsed = await parseChatJsonBody(ctx.init, ctx.requestId);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'The request body is not valid.' });
  }
  const shapeErrors = collectUnknownFields(parsed.value, ROLE_BODY_KEYS);
  const rawRole = parsed.value.role;
  const role: GroupRole | null = rawRole === 'admin' || rawRole === 'member' ? rawRole : null;
  if (role === null) {
    shapeErrors.push(fieldError('/role', 'invalid', 'role must be admin or member.'));
  }
  if (shapeErrors.length > 0 || role === null) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  const conv = requireConversationMember(ctx.store, convId as string, caller.orgId, caller.userId);
  if (!conv) return errorResponse('not_found', ctx.requestId);
  if (conv.kind !== 'channel') {
    return errorResponse('conflict', ctx.requestId, { message: 'Roles only apply to channels.' });
  }

  const me = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
  if (!me || me.role !== 'owner') return errorResponse('permission_denied', ctx.requestId);

  const target = conv.members.find((m) => m.userId === targetId);
  if (!target) return errorResponse('not_found', ctx.requestId);
  if (target.userId === caller.userId) {
    return errorResponse('conflict', ctx.requestId, { message: 'The owner cannot change its own role.' });
  }
  if (role === 'admin' && !isEligibleGroupMember(ctx.store, conv, target)) {
    return errorResponse('conflict', ctx.requestId, { message: 'Only active internal members can be admins.' });
  }

  if (target.role !== role) {
    target.role = role;
    conv.updatedAt = ctx.store.nowIso();
    ctx.store.audit(caller.orgId, 'conversation.role_changed', 'conversation', conv.id);
    publishMemberRoleChanged(ctx.store, conv, target.userId, role);
  }

  const rendered = renderMember(ctx.store, target, caller.orgId);
  if (!rendered) return errorResponse('not_found', ctx.requestId);
  return jsonResponse(rendered, 200, ctx.requestId);
}

export async function handleTransferOwnership(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const convId = parseUuid(ctx.params.id ?? '');
  if (!convId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Use a valid UUID.')],
    });
  }

  const parsed = await parseChatJsonBody(ctx.init, ctx.requestId);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'The request body is not valid.' });
  }
  const shapeErrors = collectUnknownFields(parsed.value, TRANSFER_BODY_KEYS);
  const rawUserId = parsed.value.userId;
  const parsedId = typeof rawUserId === 'string' ? parseUuid(rawUserId) : null;
  // The server refuses the nil UUID as a body id with 400, like any other malformed id.
  const targetId = parsedId === NIL_UUID ? null : parsedId;
  if (!targetId) {
    shapeErrors.push(fieldError('/userId', 'invalid', 'userId must be a valid UUID.'));
  }
  if (shapeErrors.length > 0 || !targetId) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  const conv = requireConversationMember(ctx.store, convId, caller.orgId, caller.userId);
  if (!conv) return errorResponse('not_found', ctx.requestId);
  if (conv.kind !== 'channel') {
    return errorResponse('conflict', ctx.requestId, { message: 'Ownership only applies to channels.' });
  }

  const me = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
  if (!me || me.role !== 'owner') return errorResponse('permission_denied', ctx.requestId);

  const target = conv.members.find((m) => m.userId === targetId);
  if (!target) return errorResponse('not_found', ctx.requestId);
  if (target.userId === caller.userId) {
    return errorResponse('conflict', ctx.requestId, { message: 'You already own this channel.' });
  }
  if (!isEligibleGroupMember(ctx.store, conv, target)) {
    return errorResponse('conflict', ctx.requestId, { message: 'Only active internal members can own a channel.' });
  }

  me.role = 'admin';
  target.role = 'owner';
  conv.updatedAt = ctx.store.nowIso();
  recordOwnerTransfer(ctx.store, conv, caller.orgId, caller.userId, target.userId, 'manual');

  return noContentResponse(ctx.requestId);
}
