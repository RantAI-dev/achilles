import type { Message } from '../../api/clients/chat';
import {
  activeEligibleMembers,
  type ConversationMemberRecord,
  type ConversationRecord,
  type GroupRole,
  type MessageRecord,
  renderConversation,
} from '../chatStore';
import {
  buildEventPreview,
  collectThreadRecipients,
  findActiveEligibleMember,
} from '../chatStoreMessages';
import { ingestThreadReplies } from '../chatThreadNotifications';
import { messageNotificationPreview } from '../../lib/notifications/messagePreview';
import { resolveMentionEventRecipients } from './chatMentions';
import type { DemoStore } from '../store';
import { onDemoTargetedMessage } from '../chatNotificationSource';
import { isVisibleToMember, recipientsWhoSee, threadSeqFor } from '../chatHistoryVisibility';
import { withQuoteFor } from '../chatQuotes';
import { randomUuid } from '../../lib/randomUuid';
import { publishChatMemberRevoked } from '../accessRevokedEvents';

export function publishConversationCreated(store: DemoStore, conv: ConversationRecord): void {
  const eventId = randomUuid();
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

/** One event id, sent to each member in turn: the same frame reaches every recipient. */
function publishToMembers(
  store: DemoStore,
  members: readonly ConversationMemberRecord[],
  eventType: string,
  data: unknown
): void {
  const eventId = randomUuid();
  const occurredAt = store.nowIso();
  for (const member of members) {
    store.eventBus.publishToUser(member.orgId, member.userId, {
      id: eventId,
      type: eventType,
      occurredAt,
      tenantId: member.orgId,
      data,
    });
  }
}

export function publishConversationEvent(
  store: DemoStore,
  conv: ConversationRecord,
  eventType: string,
  data: unknown
): void {
  publishToMembers(store, activeEligibleMembers(store, conv), eventType, data);
}

/**
 * W2-13: a message event goes only to the rows that can see the message, never to the others.
 * W2-17: each recipient gets the quote summary rendered for its own cut.
 */
function publishMessageEvent(
  store: DemoStore,
  conv: ConversationRecord,
  message: Message,
  eventType: 'message.created' | 'message.updated'
): void {
  const threadSeq = threadSeqFor(store, conv.id, message.seq, message.threadRootId);
  const eventId = randomUuid();
  const occurredAt = store.nowIso();
  for (const member of recipientsWhoSee(activeEligibleMembers(store, conv), threadSeq)) {
    store.eventBus.publishToUser(member.orgId, member.userId, {
      id: eventId,
      type: eventType,
      occurredAt,
      tenantId: member.orgId,
      data: {
        conversationId: conv.id,
        message: withQuoteFor(store, conv, member, message),
      },
    });
  }
}

export function publishMessageCreated(
  store: DemoStore,
  conv: ConversationRecord,
  message: Message
): void {
  publishMessageEvent(store, conv, message, 'message.created');
}

export function publishMessageUpdated(
  store: DemoStore,
  conv: ConversationRecord,
  message: Message
): void {
  publishMessageEvent(store, conv, message, 'message.updated');
}

export function publishMessageReplied(
  store: DemoStore,
  conv: ConversationRecord,
  rootMsg: MessageRecord,
  replyMsg: MessageRecord,
  senderUserId: string,
  skipUserIds: ReadonlySet<string> = new Set()
): void {
  const recipients = collectThreadRecipients(store, conv, rootMsg, senderUserId).filter((m) =>
    isVisibleToMember(m, replyMsg)
  );
  if (recipients.length === 0) return;
  const occurredAt = store.nowIso();
  const preview = buildEventPreview(replyMsg.body);
  for (const member of recipients) {
    store.eventBus.publishToUser(member.orgId, member.userId, {
      id: randomUuid(),
      type: 'message.replied',
      occurredAt,
      tenantId: member.orgId,
      data: {
        conversationId: conv.id,
        messageId: replyMsg.id,
        senderId: senderUserId,
        recipientId: member.userId,
        preview,
        threadRootId: rootMsg.id,
      },
    });
  }
  // Channel thread replies are notified here; dm/ext_dm replies are notified from
  // `onDemoMessageCreated`, which owns the dm recipients and the mention dedupe.
  if (conv.kind === 'channel') {
    ingestThreadReplies(store, conv, rootMsg, replyMsg, senderUserId, skipUserIds);
  }
}

export function publishMessageReacted(
  store: DemoStore,
  conv: ConversationRecord,
  targetMsg: MessageRecord,
  reactorUserId: string,
  emoji: string
): void {
  if (targetMsg.senderId === reactorUserId) return;
  const authorMember = findActiveEligibleMember(store, conv, targetMsg.senderId);
  if (!authorMember || !isVisibleToMember(authorMember, targetMsg)) return;
  const occurredAt = store.nowIso();
  store.eventBus.publishToUser(authorMember.orgId, authorMember.userId, {
    id: randomUuid(),
    type: 'message.reacted',
    occurredAt,
    tenantId: authorMember.orgId,
    data: {
      conversationId: conv.id,
      messageId: targetMsg.id,
      senderId: reactorUserId,
      recipientId: authorMember.userId,
      preview: buildEventPreview(targetMsg.body),
      emoji,
    },
  });
  // Each reactor notifies the author once per message; `once` drops any repeat (W2-14).
  const messagePreview = messageNotificationPreview(targetMsg.body, targetMsg.attachments);
  store.notifications.ingestDraft(store, {
    recipientOrgId: authorMember.orgId,
    recipientUserId: authorMember.userId,
    kind: 'chat_reaction',
    source: 'chat',
    actorId: reactorUserId,
    target: { type: 'message', id: targetMsg.id, parentId: conv.id },
    preview: messagePreview ? `${emoji} ${messagePreview}` : emoji,
    groupKey: `reaction:${targetMsg.id}:${reactorUserId}`,
    groupSeq: null,
    occurredAt,
    once: true,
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
    id: randomUuid(),
    type: 'conversation.read',
    occurredAt,
    tenantId: readerOrgId,
    data: { conversationId: conv.id, lastReadSeq, unreadCount },
  });

  const memberReadEventId = randomUuid();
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

/** Tells the user who left (or was removed) and the members who remain. Call after the roster row is gone. */
export function publishLeaveEvents(
  store: DemoStore,
  conv: ConversationRecord,
  leaverOrgId: string,
  leaverUserId: string,
  reason: 'left' | 'removed' = 'left'
): void {
  const occurredAt = store.nowIso();
  store.eventBus.publishToUser(leaverOrgId, leaverUserId, {
    id: randomUuid(),
    type: 'conversation.left',
    occurredAt,
    tenantId: leaverOrgId,
    data: { conversationId: conv.id, reason },
  });
  store.notifications.publishRestricted(store, leaverOrgId, leaverUserId);
  publishChatMemberRevoked(store, leaverOrgId, leaverUserId);

  publishConversationEvent(store, conv, 'conversation.members_removed', {
    conversationId: conv.id,
    userIds: [leaverUserId],
  });
}

export function publishMemberRoleChanged(
  store: DemoStore,
  conv: ConversationRecord,
  userId: string,
  role: GroupRole
): void {
  publishConversationEvent(store, conv, 'conversation.member_role_changed', {
    conversationId: conv.id,
    userId,
    role,
  });
}

/** `fromUserId` is null when the group had no owner (assign-owner, W2-11). */
export function publishOwnerTransferred(
  store: DemoStore,
  conv: ConversationRecord,
  fromUserId: string | null,
  toUserId: string,
  reason: 'manual' | 'left' | 'deactivated' | 'assigned'
): void {
  publishConversationEvent(store, conv, 'conversation.owner_transferred', {
    conversationId: conv.id,
    fromUserId,
    toUserId,
    reason,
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

export function publishMessageMentioned(
  store: DemoStore,
  conv: ConversationRecord,
  msg: MessageRecord,
  senderUserId: string,
  storedMentionUserIds: readonly string[],
  hasMentionAll: boolean,
  groupMemberIds: readonly string[] = []
): void {
  const recipients = resolveMentionEventRecipients(
    store,
    conv,
    senderUserId,
    storedMentionUserIds,
    hasMentionAll,
    groupMemberIds
  ).filter((m) => isVisibleToMember(m, msg));
  if (recipients.length === 0) return;
  const occurredAt = store.nowIso();
  const preview = buildEventPreview(msg.body);
  const notifyPreview = messageNotificationPreview(msg.body, msg.attachments);
  for (const member of recipients) {
    store.eventBus.publishToUser(member.orgId, member.userId, {
      id: randomUuid(),
      type: 'message.mentioned',
      occurredAt,
      tenantId: member.orgId,
      data: {
        conversationId: conv.id,
        messageId: msg.id,
        senderId: senderUserId,
        recipientId: member.userId,
        preview,
      },
    });
    onDemoTargetedMessage(store, 'chat_mention', {
      conversationId: conv.id,
      messageId: msg.id,
      senderId: senderUserId,
      recipientOrgId: member.orgId,
      recipientId: member.userId,
      preview: notifyPreview,
      occurredAt,
    });
  }
}

export function publishMessageBuzzed(
  store: DemoStore,
  conv: ConversationRecord,
  msg: MessageRecord,
  buzzId: string,
  senderUserId: string,
  recipients: readonly ConversationMemberRecord[]
): void {
  const visible = recipients.filter((m) => isVisibleToMember(m, msg));
  if (visible.length === 0) return;
  const occurredAt = store.nowIso();
  const preview = buildEventPreview(msg.body);
  const notifyPreview = messageNotificationPreview(msg.body, msg.attachments);
  for (const member of visible) {
    store.eventBus.publishToUser(member.orgId, member.userId, {
      id: randomUuid(),
      type: 'message.buzzed',
      occurredAt,
      tenantId: member.orgId,
      data: {
        conversationId: conv.id,
        messageId: msg.id,
        senderId: senderUserId,
        buzzId,
        recipientId: member.userId,
        preview,
      },
    });
    onDemoTargetedMessage(store, 'chat_buzz', {
      conversationId: conv.id,
      messageId: msg.id,
      senderId: senderUserId,
      recipientOrgId: member.orgId,
      recipientId: member.userId,
      preview: notifyPreview,
      occurredAt,
    });
  }
}

export function publishMessageBuzzAcknowledged(
  store: DemoStore,
  conv: ConversationRecord,
  msg: MessageRecord,
  buzzId: string,
  acknowledgerOrgId: string,
  acknowledgerUserId: string,
  acknowledgedAt: string
): void {
  const occurredAt = store.nowIso();
  const data = {
    conversationId: conv.id,
    messageId: msg.id,
    buzzId,
    userId: acknowledgerUserId,
    acknowledgedAt,
  };
  const senderMember = findActiveEligibleMember(store, conv, msg.senderId);
  if (
    senderMember &&
    isVisibleToMember(senderMember, msg) &&
    !(senderMember.orgId === acknowledgerOrgId && senderMember.userId === acknowledgerUserId)
  ) {
    store.eventBus.publishToUser(senderMember.orgId, senderMember.userId, {
      id: randomUuid(),
      type: 'message.buzz_acknowledged',
      occurredAt,
      tenantId: senderMember.orgId,
      data,
    });
  }
  store.eventBus.publishToUser(acknowledgerOrgId, acknowledgerUserId, {
    id: randomUuid(),
    type: 'message.buzz_acknowledged',
    occurredAt,
    tenantId: acknowledgerOrgId,
    data,
  });
}
