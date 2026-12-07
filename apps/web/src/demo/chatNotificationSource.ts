import { ingestThreadReplies } from './chatThreadNotifications';
import {
  activeEligibleMembers,
  type ConversationRecord,
  type MessageRecord,
} from './chatStore';
import { messageNotificationPreview } from '../lib/notifications/messagePreview';
import type { DemoStore } from './store';

/**
 * Demo Chat NotificationSource matching plan items 7 and 9 (`crates/achilles-server/src/notifications/chat_source.rs`).
 *
 * `mentionedUserIds` carries the ids the same message mentioned, so a reply does not also notify
 * them as `chat_thread_reply`: mention wins (docs/notifications.md, W2-14).
 */
export function onDemoMessageCreated(
  store: DemoStore,
  conv: ConversationRecord,
  message: MessageRecord,
  mentionedUserIds: ReadonlySet<string> = new Set()
): void {
  if (message.kind === 'system') {
    return;
  }
  if (conv.kind !== 'dm' && conv.kind !== 'ext_dm') {
    return;
  }

  // A reply in a dm/ext_dm is a thread reply for every other active member, never `chat_dm`.
  const threadRootId = store.chat.extras.threadRootId(message.id);
  if (threadRootId !== null) {
    const root = store.chat.messagesByConversation
      .get(conv.id)
      ?.find((m) => m.id === threadRootId);
    if (root) {
      ingestThreadReplies(store, conv, root, message, message.senderId, mentionedUserIds);
    }
    return;
  }

  const recipients = activeEligibleMembers(store, conv);
  const preview = messageNotificationPreview(message.body, message.attachments);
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
  store.notifications.closeThreadRepliesRead(store, orgId, userId, conversationId, lastReadSeq);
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
