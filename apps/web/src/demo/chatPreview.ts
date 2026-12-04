import type { MessagePreview } from '../api/clients/chat';
import type { ConversationRecord } from './chatStore';
import type { DemoStore } from './store';

export type MessagePreviewResponse = MessagePreview;

/** Server rule (docs/chat.md, W2-1 additions): the first 200 Unicode scalar values, no ellipsis. */
export const PREVIEW_BODY_CHARS = 200;

export function previewBody(body: string): string {
  return Array.from(body).slice(0, PREVIEW_BODY_CHARS).join('');
}

/** The message at `conv.lastSeq`, as the server's `lastMessage`; `null` with no messages. */
export function lastMessagePreview(store: DemoStore, conv: ConversationRecord): MessagePreviewResponse | null {
  const messages = store.chat.messagesByConversation.get(conv.id) ?? [];
  const last = messages.find((m) => m.seq === conv.lastSeq);
  if (!last) return null;
  return {
    id: last.id,
    seq: last.seq,
    senderId: last.senderId,
    senderDisplayName: store.users.get(last.senderId)?.displayName ?? '',
    body: previewBody(last.body),
    attachmentCount: last.attachments.length,
    createdAt: last.createdAt,
    threadRootId: store.chat.extras.threadRootId(last.id),
    kind: last.kind,
  };
}
