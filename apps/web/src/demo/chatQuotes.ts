import type { Message } from '../api/clients/chat';
import { findVisibleMessage, isVisibleToMember } from './chatHistoryVisibility';
import type { ConversationMemberRecord, ConversationRecord, MessageRecord } from './chatStore';
import { buildEventPreview, findMessageInConversation } from './chatStoreMessages';
import { attachmentNotificationPreview } from '../lib/notifications/messagePreview';
import type { DemoStore } from './store';

/*
 * W2-17 quote reply (docs/chat.md). A quote stores only the quoted message's id. The summary is
 * rendered at read time for each reader, so the reader's cut decides whether it is available.
 */

export type QuotedMessage = NonNullable<Message['quotedMessage']>;

/** The summary a reader gets when the quoted message is hidden from them. Every field but `isAvailable` is null. */
export const UNAVAILABLE_QUOTE: Readonly<QuotedMessage> = Object.freeze({
  messageId: null,
  isAvailable: false,
  senderId: null,
  senderDisplayName: null,
  kind: null,
  snippet: null,
  attachmentKind: null,
  attachmentCount: null,
  seq: null,
  threadRootId: null,
  createdAt: null,
});

/** The one refusal of a quote target (decision 3). It does not say why the target was refused. */
export const QUOTE_TARGET_REFUSED = 'Quote target must be a message you can see in this conversation.';

/** The snippet: the trimmed body cut to 140 characters, or the attachment wording when the body is blank. */
export function quoteSnippet(msg: MessageRecord): string | null {
  return buildEventPreview(msg.body) ?? buildEventPreview(attachmentNotificationPreview(msg.attachments) ?? '');
}

function attachmentKindOf(msg: MessageRecord): 'image' | 'file' | null {
  if (msg.attachments.length === 0) return null;
  return msg.attachments.every((a) => a.contentType.startsWith('image/')) ? 'image' : 'file';
}

/** The summary of `quoted` for `reader`, or the unavailable stub when the reader's cut hides it (or it is missing). */
export function renderQuote(
  store: DemoStore,
  reader: ConversationMemberRecord | undefined,
  quoted: MessageRecord | undefined
): QuotedMessage {
  if (!quoted || !isVisibleToMember(reader, quoted)) return { ...UNAVAILABLE_QUOTE };
  return {
    messageId: quoted.id,
    isAvailable: true,
    senderId: quoted.senderId,
    senderDisplayName: store.users.get(quoted.senderId)?.displayName ?? '',
    kind: quoted.kind,
    snippet: quoteSnippet(quoted),
    attachmentKind: attachmentKindOf(quoted),
    attachmentCount: quoted.attachments.length,
    seq: quoted.seq,
    threadRootId: store.chat.extras.threadRootId(quoted.id),
    createdAt: quoted.createdAt,
  };
}

/** The quote summary of message `messageId` as `reader` sees it; `null` when the message quotes nothing. */
export function quotedMessageFor(
  store: DemoStore,
  conv: ConversationRecord,
  reader: ConversationMemberRecord | undefined,
  messageId: string
): QuotedMessage | null {
  const quotedId = store.chat.extras.quotedMessageId(messageId);
  if (quotedId === null) return null;
  return renderQuote(store, reader, findMessageInConversation(store, conv.id, quotedId));
}

/** A stored message as `reader` sees it, with the reader's quote summary. */
export function messageForReader(
  store: DemoStore,
  conv: ConversationRecord,
  reader: ConversationMemberRecord | undefined,
  msg: MessageRecord
): Message {
  return withQuoteFor(store, conv, reader, store.chat.extras.toMessageResponse(msg));
}

/** A wire message with the quote rendered for one recipient (message.created and message.updated frames). */
export function withQuoteFor(
  store: DemoStore,
  conv: ConversationRecord,
  reader: ConversationMemberRecord | undefined,
  wire: Message
): Message {
  return { ...wire, quotedMessage: quotedMessageFor(store, conv, reader, wire.id) };
}

/**
 * The message a send may quote, or `undefined` for every refusal (decision 1 and 3). The target must be
 * visible to the sender, not a system message, and in scope: a top-level send quotes a top-level message;
 * a thread reply quotes its root or another reply of that root.
 */
export function findQuoteTarget(
  store: DemoStore,
  conv: ConversationRecord,
  sender: ConversationMemberRecord | undefined,
  quotedId: string,
  threadRootId: string | null
): MessageRecord | undefined {
  const quoted = findVisibleMessage(store, conv, sender, quotedId);
  if (!quoted || quoted.kind === 'system') return undefined;
  const quotedRoot = store.chat.extras.threadRootId(quoted.id);
  if (threadRootId === null) return quotedRoot === null ? quoted : undefined;
  return quoted.id === threadRootId || quotedRoot === threadRootId ? quoted : undefined;
}
