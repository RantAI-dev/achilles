import { isVisibleToMember } from './chatHistoryVisibility';
import {
  activeEligibleMembers,
  type ConversationMemberRecord,
  type ConversationRecord,
  type MessageRecord,
} from './chatStore';
import { collectThreadRecipients } from './chatStoreMessages';
import { resolveMentionEventRecipients } from './handlers/chatMentions';
import { messageNotificationPreview } from '../lib/notifications/messagePreview';
import type { DemoStore } from './store';

/** The mention targets of one send, as user ids, for the thread-reply dedupe (W2-14). */
export function mentionedUserIdsForSend(
  store: DemoStore,
  conv: ConversationRecord,
  senderUserId: string,
  storedMentionUserIds: readonly string[],
  hasMentionAll: boolean,
  groupMemberIds: readonly string[]
): Set<string> {
  return new Set(
    resolveMentionEventRecipients(store, conv, senderUserId, storedMentionUserIds, hasMentionAll, groupMemberIds)
      .map((m) => m.userId)
  );
}

/**
 * `chat_thread_reply` drafts (docs/notifications.md, W2-14): in a channel the recipients are the
 * `message.replied` ones (root author and earlier repliers, never the sender); in a dm/ext_dm a
 * reply notifies every other active member. Anyone in `skipUserIds` is left out: the people the same
 * message mentioned (mention wins) and, in a channel, the quoted author (quote wins, W2-17).
 */
export function ingestThreadReplies(
  store: DemoStore,
  conv: ConversationRecord,
  rootMsg: MessageRecord,
  replyMsg: MessageRecord,
  senderUserId: string,
  skipUserIds: ReadonlySet<string> = new Set()
): void {
  // W2-13: a member whose cut hides the reply gets no row, as the server's dispatcher drops them.
  const recipients: ConversationMemberRecord[] = (
    conv.kind === 'channel'
      ? collectThreadRecipients(store, conv, rootMsg, senderUserId)
      : activeEligibleMembers(store, conv).filter((m) => m.userId !== senderUserId)
  ).filter((m) => isVisibleToMember(m, replyMsg));
  if (recipients.length === 0) return;
  const preview = messageNotificationPreview(replyMsg.body, replyMsg.attachments);
  for (const member of recipients) {
    if (skipUserIds.has(member.userId)) continue;
    store.notifications.ingestDraft(store, {
      recipientOrgId: member.orgId,
      recipientUserId: member.userId,
      kind: 'chat_thread_reply',
      source: 'chat',
      actorId: senderUserId,
      target: { type: 'message', id: rootMsg.id, parentId: conv.id },
      preview,
      groupKey: `thread:${rootMsg.id}`,
      groupSeq: replyMsg.seq,
      occurredAt: replyMsg.createdAt,
    });
  }
}
