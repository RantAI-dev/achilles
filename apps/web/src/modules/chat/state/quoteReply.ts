import type { QueryClient } from '@tanstack/react-query';
import type { Message, QuotedMessage } from '../../../api/clients/chat';
import { chatKeys } from '../../../api/queries/chatKeys';
import type { ChatMessage } from '../mentionBuzzTypes';
import { messageQueryKey, type ThreadLog } from './threadLog';

/** What the reply bar shows for one chosen target, computed at pick time from the message row. */
export interface QuoteReplyTarget {
  messageId: string;
  senderName: string;
  snippet: string;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function isImage(contentType: string): boolean {
  return contentType.trim().toLowerCase().startsWith('image/');
}

/** Attachment wording for a body-less message (W2-17 snippet wording). */
export function attachmentSnippet(
  attachments: readonly { contentType: string; filename: string }[]
): string {
  if (attachments.length === 0) return '';
  if (attachments.length === 1) {
    const att = attachments[0];
    return isImage(att.contentType) ? 'Sent an image' : `Sent a file: ${att.filename}`;
  }
  const allImages = attachments.every((a) => isImage(a.contentType));
  return allImages ? `Sent ${attachments.length} images` : `Sent ${attachments.length} files`;
}

/** Snippet for the reply bar before sending: the body on one line, else the attachment wording. */
export function quoteSnippetFor(message: ChatMessage): string {
  const body = oneLine(message.body ?? '');
  if (body) return body;
  return attachmentSnippet(message.attachments ?? []);
}

export function quoteReplyTargetFor(
  message: ChatMessage,
  nameOf?: (userId: string) => string
): QuoteReplyTarget {
  const senderName = (nameOf?.(message.senderId) ?? '').trim() || message.senderId;
  return { messageId: message.id, senderName, snippet: quoteSnippetFor(message) };
}

/**
 * A client-side stand-in for the server's per-reader quote summary, shown on the pending bubble
 * until the send response (or a live frame) replaces it with the real one. Without the target
 * message the summary is the unavailable shape, which renders as "Message unavailable".
 */
export function quotedSummaryFromMessage(message: ChatMessage | null | undefined): QuotedMessage {
  if (!message) {
    return {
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
    };
  }
  const snippet = quoteSnippetFor(message);
  const attachments = message.attachments ?? [];
  const allImages = attachments.length > 0 && attachments.every((a) => isImage(a.contentType));
  return {
    messageId: message.id,
    isAvailable: true,
    senderId: message.senderId,
    senderDisplayName: '',
    kind: message.kind ?? 'text',
    snippet: snippet || null,
    attachmentKind:
      attachments.length === 0 ? null : allImages ? 'image' : ('file' as const),
    attachmentCount: attachments.length,
    seq: message.seq,
    threadRootId: message.threadRootId ?? null,
    createdAt: message.createdAt,
  };
}

/**
 * Finds the quote target the way the viewer holds it: the main log, any thread log of the
 * conversation, or a single-message fetch cache (the thread panel's root fallback).
 */
export function findQuotedMessage(
  queryClient: QueryClient,
  epoch: number,
  conversationId: string,
  messageId: string
): ChatMessage | null {
  const mainLog = queryClient.getQueryData<{ messages?: Message[] }>(
    chatKeys.messages(epoch, conversationId)
  );
  const inMain = mainLog?.messages?.find((m) => m.id === messageId);
  if (inMain) return inMain;

  const threadQueries = queryClient.getQueriesData<ThreadLog>({
    queryKey: ['chat', epoch, 'thread', conversationId],
  });
  for (const [, tLog] of threadQueries) {
    const inThread = tLog?.replies.find((m) => m.id === messageId);
    if (inThread) return inThread;
  }

  const single = queryClient.getQueryData<Message>(
    messageQueryKey(epoch, conversationId, messageId)
  );
  return single ?? null;
}
