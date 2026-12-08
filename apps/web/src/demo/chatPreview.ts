import type { MessagePreview } from '../api/clients/chat';
import type { ConversationMemberRecord, ConversationRecord } from './chatStore';
import { visibleMessages } from './chatHistoryVisibility';
import type { DemoStore } from './store';
import { listAttachmentPreview } from '../lib/notifications/messagePreview';

export type MessagePreviewResponse = MessagePreview;

/** Server rule (docs/chat.md, W2-1 additions): the first 200 Unicode scalar values, no ellipsis. */
export const PREVIEW_BODY_CHARS = 200;

export function previewBody(body: string): string {
  return Array.from(body).slice(0, PREVIEW_BODY_CHARS).join('');
}

/** The newest message the roster row can see, as the server's `lastMessage`; `null` when none. */
export function lastMessagePreview(
  store: DemoStore,
  conv: ConversationRecord,
  member: ConversationMemberRecord
): MessagePreviewResponse | null {
  const messages = visibleMessages(store, conv, member);
  const last = messages.length > 0 ? messages[messages.length - 1] : undefined;
  if (!last) return null;
  return {
    id: last.id,
    seq: last.seq,
    senderId: last.senderId,
    senderDisplayName: store.users.get(last.senderId)?.displayName ?? '',
    body: previewBody(last.body),
    attachmentCount: last.attachments.length,
    attachmentPreview: listAttachmentPreview(last.body, last.attachments),
    createdAt: last.createdAt,
    threadRootId: store.chat.extras.threadRootId(last.id),
    kind: last.kind,
    system: last.system ?? null,
  };
}
