import { isVisibleToMember } from './chatHistoryVisibility';
import type { ConversationRecord, MessageRecord } from './chatStore';
import { buildEventPreview, findActiveEligibleMember } from './chatStoreMessages';
import { messageNotificationPreview } from '../lib/notifications/messagePreview';
import type { DemoStore } from './store';
import { randomUuid } from '../lib/randomUuid';

/**
 * `message.quoted` and `chat_quote_reply` for the quoted author (docs/notifications.md, W2-17). Only in
 * a channel: a dm or ext_dm already notifies the other member. Never the sender, and only when the
 * author's cut shows the quoted message. The frame goes out like the server's outbox row; the row is
 * skipped when the same message mentioned the author (mention wins).
 *
 * Returns the ids that received the row, so a thread reply leaves them out (quote wins over thread reply).
 */
export function notifyQuotedAuthor(
  store: DemoStore,
  conv: ConversationRecord,
  quoting: MessageRecord,
  quoted: MessageRecord,
  mentionedUserIds: ReadonlySet<string>
): Set<string> {
  const notified = new Set<string>();
  if (conv.kind !== 'channel') return notified;
  if (quoted.senderId === quoting.senderId) return notified;

  const author = findActiveEligibleMember(store, conv, quoted.senderId);
  if (!author || !isVisibleToMember(author, quoted)) return notified;

  store.eventBus.publishToUser(author.orgId, author.userId, {
    id: randomUuid(),
    type: 'message.quoted',
    occurredAt: quoting.createdAt,
    tenantId: author.orgId,
    data: {
      conversationId: conv.id,
      messageId: quoting.id,
      senderId: quoting.senderId,
      recipientId: author.userId,
      preview: buildEventPreview(quoting.body),
      quotedMessageId: quoted.id,
    },
  });
  if (mentionedUserIds.has(quoted.senderId)) return notified;

  const row = store.notifications.ingestDraft(store, {
    recipientOrgId: author.orgId,
    recipientUserId: author.userId,
    kind: 'chat_quote_reply',
    source: 'chat',
    actorId: quoting.senderId,
    target: { type: 'message', id: quoting.id, parentId: conv.id },
    preview: messageNotificationPreview(quoting.body, quoting.attachments),
    groupKey: null,
    groupSeq: null,
    occurredAt: quoting.createdAt,
  });
  if (row) notified.add(author.userId);
  return notified;
}
