import { attachmentCountLabel } from '../modules/chat/chatHelpers';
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
  // An attachment-only message has no text; preview it the way the chat list does.
  const trimmedBody = message.body.trim();
  const preview =
    trimmedBody !== ''
      ? trimmedBody
      : message.attachments.length > 0
        ? attachmentCountLabel(message.attachments.length)
        : null;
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
      preview,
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

/** `message.mentioned` and `message.buzzed` rows, as `on_targeted_message` in chat_source.rs. */
export function onDemoTargetedMessage(
  store: DemoStore,
  kind: 'chat_mention' | 'chat_buzz',
  event: {
    conversationId: string;
    messageId: string;
    senderId: string;
    recipientOrgId: string;
    recipientId: string;
    preview: string | null;
    occurredAt: string;
  }
): void {
  store.notifications.ingestDraft(store, {
    recipientOrgId: event.recipientOrgId,
    recipientUserId: event.recipientId,
    kind,
    source: 'chat',
    actorId: event.senderId,
    target: { type: 'message', id: event.messageId, parentId: event.conversationId },
    preview: event.preview,
    groupKey: null,
    groupSeq: null,
    occurredAt: event.occurredAt,
  });
}
