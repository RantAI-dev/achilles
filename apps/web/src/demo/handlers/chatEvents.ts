import {
  activeEligibleMembers,
  type ConversationRecord,
  type MessageResponse,
  renderConversation,
} from '../chatStore';
import type { DemoStore } from '../store';

export function publishConversationCreated(store: DemoStore, conv: ConversationRecord): void {
  const eventId = crypto.randomUUID();
  const occurredAt = store.nowIso();
  for (const member of activeEligibleMembers(store, conv)) {
    const rendered = renderConversation(store, conv, member.orgId, member.userId);
    if (!rendered) continue;
    store.eventBus.publishToUser(member.orgId, member.userId, {
      id: eventId,
      type: 'conversation.created',
      occurredAt,
      tenantId: member.orgId,
      data: { conversation: rendered },
    });
  }
}

export function publishConversationEvent(
  store: DemoStore,
  conv: ConversationRecord,
  eventType: string,
  data: unknown
): void {
  const eventId = crypto.randomUUID();
  const occurredAt = store.nowIso();
  for (const member of activeEligibleMembers(store, conv)) {
    store.eventBus.publishToUser(member.orgId, member.userId, {
      id: eventId,
      type: eventType,
      occurredAt,
      tenantId: member.orgId,
      data,
    });
  }
}

export function publishMessageCreated(
  store: DemoStore,
  conv: ConversationRecord,
  message: MessageResponse
): void {
  publishConversationEvent(store, conv, 'message.created', {
    conversationId: conv.id,
    message,
  });
}

export function publishReadEvents(
  store: DemoStore,
  conv: ConversationRecord,
  readerOrgId: string,
  readerUserId: string,
  lastReadSeq: number,
  unreadCount: number
): void {
  const occurredAt = store.nowIso();
  store.eventBus.publishToUser(readerOrgId, readerUserId, {
    id: crypto.randomUUID(),
    type: 'conversation.read',
    occurredAt,
    tenantId: readerOrgId,
    data: { conversationId: conv.id, lastReadSeq, unreadCount },
  });

  const memberReadEventId = crypto.randomUUID();
  for (const member of activeEligibleMembers(store, conv)) {
    store.eventBus.publishToUser(member.orgId, member.userId, {
      id: memberReadEventId,
      type: 'conversation.member_read',
      occurredAt,
      tenantId: member.orgId,
      data: { conversationId: conv.id, userId: readerUserId, lastReadSeq },
    });
  }
}

export function publishLeaveEvents(
  store: DemoStore,
  conv: ConversationRecord,
  leaverOrgId: string,
  leaverUserId: string
): void {
  const occurredAt = store.nowIso();
  store.eventBus.publishToUser(leaverOrgId, leaverUserId, {
    id: crypto.randomUUID(),
    type: 'conversation.left',
    occurredAt,
    tenantId: leaverOrgId,
    data: { conversationId: conv.id, reason: 'left' },
  });

  publishConversationEvent(store, conv, 'conversation.members_removed', {
    conversationId: conv.id,
    userIds: [leaverUserId],
  });
}

export function publishMemberUpdatedForUser(
  store: DemoStore,
  orgId: string,
  userId: string,
  isActive: boolean
): void {
  for (const conv of store.chat.conversations.values()) {
    if (!store.chat.findMember(conv, orgId, userId)) continue;
    publishConversationEvent(store, conv, 'conversation.member_updated', {
      conversationId: conv.id,
      userId,
      isActive,
    });
  }
}
