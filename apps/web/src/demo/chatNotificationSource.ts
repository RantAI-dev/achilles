import {
  activeEligibleMembers,
  type ConversationRecord,
  type MessageRecord,
} from './chatStore';
import type { DemoStore } from './store';

/**
 * Demo Chat NotificationSource matching plan items 7 and 9 (`crates/achilles-server/src/notifications/chat_source.rs`).
 */
export function onDemoMessageCreated(
  store: DemoStore,
  conv: ConversationRecord,
  message: MessageRecord
): void {
  if (conv.kind !== 'dm' && conv.kind !== 'ext_dm') {
    return;
  }

  const recipients = activeEligibleMembers(store, conv);
  for (const member of recipients) {
    if (member.userId === message.senderId) continue;
    store.notifications.ingestDraft(store, {
      recipientOrgId: member.orgId,
      recipientUserId: member.userId,
      kind: 'chat_dm',
      source: 'chat',
      actorId: message.senderId,
      target: {
        type: 'conversation',
        id: conv.id,
        parentId: null,
      },
      preview: message.body,
      groupKey: conv.id,
      groupSeq: message.seq,
      occurredAt: message.createdAt,
    });
  }
}

export function onDemoConversationRead(
  store: DemoStore,
  orgId: string,
  userId: string,
  conversationId: string,
  lastReadSeq: number
): void {
  store.notifications.closeGroupRead(store, {
    orgId,
    userId,
    source: 'chat',
    kind: 'chat_dm',
    groupKey: conversationId,
    upToSeq: lastReadSeq,
  });
}
