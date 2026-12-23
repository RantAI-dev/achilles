// Dissolving a group chat (W2-11, docs/chat.md "W2-11 additions"): the owner or an org admin of the
// channel's org removes every roster row, marks the channel dissolved and archived, and tells each
// removed member. The server's rules live in crates/achilles-message/src/service/dissolve.rs.
import { publishChatMemberRevoked } from '../accessRevokedEvents';
import { callConversationClosed } from '../callsLifecycle';
import type { ConversationMemberRecord, ConversationRecord } from '../chatStore';
import { errorResponse, fieldError, noContentResponse, parseUuid } from '../http';
import type { DemoStore } from '../store';
import { type RequestContext, resolveCaller } from './auth';
import { isOrgAdmin, parseNoFieldsBody } from './chatArchive';
import { NIL_UUID } from './chatShared';
import { randomUuid } from '../../lib/randomUuid';

/** One `conversation.left` per removed member, targeted at that member only (the client drops the room). */
function publishDissolvedLeft(store: DemoStore, conv: ConversationRecord, member: ConversationMemberRecord): void {
  store.eventBus.publishToUser(member.orgId, member.userId, {
    id: randomUuid(),
    type: 'conversation.left',
    occurredAt: store.nowIso(),
    tenantId: member.orgId,
    data: { conversationId: conv.id, reason: 'dissolved' },
  });
}

export async function handleDissolveConversation(ctx: RequestContext): Promise<Response> {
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

  if (convId === NIL_UUID) return errorResponse('not_found', ctx.requestId);
  const conv = ctx.store.chat.conversations.get(convId);
  if (!conv) return errorResponse('not_found', ctx.requestId);

  // An org admin reaches a channel of their own org without being on its roster; anyone else is 404.
  const member = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
  const orgAdminOfChannel = isOrgAdmin(caller) && conv.kind === 'channel' && conv.orgId === caller.orgId;
  if (!member && !orgAdminOfChannel) return errorResponse('not_found', ctx.requestId);
  if (conv.kind !== 'channel') {
    return errorResponse('conflict', ctx.requestId, { message: 'Only channels can be dissolved.' });
  }

  // The server reads this under the counter lock, so a dissolve that waited behind another answers 404.
  if (conv.dissolvedAt !== null) return errorResponse('not_found', ctx.requestId);
  const isOwner = member?.role === 'owner';
  if (!(orgAdminOfChannel || isOwner)) return errorResponse('permission_denied', ctx.requestId);

  const removed = conv.members;
  const now = ctx.store.nowIso();
  conv.members = [];
  conv.dissolvedAt = now;
  conv.dissolvedBy = caller.userId;
  conv.dissolvedOrder = ctx.store.chat.nextOrder();
  // An active channel is archived by the same person; an archive that already exists is kept.
  if (conv.archivedAt === null) {
    conv.archivedAt = now;
    conv.archivedBy = caller.userId;
    conv.archivedOrder = ctx.store.chat.nextOrder();
  }
  conv.updatedAt = now;
  ctx.store.audit(caller.orgId, 'conversation.dissolved', 'conversation', conv.id);
  callConversationClosed(ctx.store, conv, 'dissolved');
  for (const removedMember of removed) {
    publishDissolvedLeft(ctx.store, conv, removedMember);
    publishChatMemberRevoked(ctx.store, removedMember.orgId, removedMember.userId);
    ctx.store.notifications.publishRestricted(ctx.store, removedMember.orgId, removedMember.userId);
  }
  return noContentResponse(ctx.requestId);
}
