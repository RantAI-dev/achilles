import type { Transport } from '../http';
import type { components } from '../schema.gen';
import { fetchAllPages } from './pages';

export type ConversationKind = components['schemas']['ConversationKind'];

// Goes away once scripts/gen-api.sh picks up the server's PR3a message fields.
type MessagePr3aFields = {
  kind: 'text' | 'system' | 'card';
  mentionUserIds: string[];
  hasMentionAll: boolean;
  buzzedAt: string | null;
};

export type Message = components['schemas']['MessageResponse'] & MessagePr3aFields;
export type MessagePreview = components['schemas']['MessagePreviewResponse'] &
  Pick<MessagePr3aFields, 'kind'>;
export type Conversation = Omit<components['schemas']['ConversationResponse'], 'lastMessage'> & {
  lastMessage: MessagePreview | null;
};
export type Attachment = components['schemas']['AttachmentResponse'];
export type Member = components['schemas']['MemberResponse'];
export type ReadState = components['schemas']['MarkReadResponse'];
export type MessagePage = Omit<components['schemas']['MessagePageResponse'], 'data'> & {
  data: Message[];
};
export type CreateConversationRequest = components['schemas']['CreateConversationRequest'];
export type AttachmentDownload = components['schemas']['DownloadBlobResponse'];

export interface SendMentions {
  mentionUserIds: string[];
  hasMentionAll: boolean;
}

const enc = encodeURIComponent;

/** Every conversation the caller belongs to (docs/chat.md route 1), all pages, in server order. */
export function listConversations(t: Transport, signal?: AbortSignal): Promise<Conversation[]> {
  return fetchAllPages<Conversation>(t, '/v1/conversations', 200, signal);
}

export function getConversation(t: Transport, id: string, signal?: AbortSignal): Promise<Conversation> {
  return t.request<Conversation>({ method: 'GET', path: `/v1/conversations/${enc(id)}`, signal });
}

/** Creates a channel, or opens the caller's dm or ext_dm with `userId` (201 new, 200 existing). */
export function createConversation(t: Transport, body: CreateConversationRequest): Promise<Conversation> {
  return t.request<Conversation>({ method: 'POST', path: '/v1/conversations', body });
}

export function listMembers(t: Transport, id: string, signal?: AbortSignal): Promise<Member[]> {
  return fetchAllPages<Member>(t, `/v1/conversations/${enc(id)}/members`, 200, signal);
}

export function addMembers(t: Transport, id: string, userIds: string[]): Promise<Conversation> {
  return t.request<Conversation>({
    method: 'POST',
    path: `/v1/conversations/${enc(id)}/members`,
    body: { userIds },
  });
}

export function leaveConversation(t: Transport, id: string): Promise<void> {
  return t.request<void>({
    method: 'POST',
    path: `/v1/conversations/${enc(id)}/leave`,
  });
}

/**
 * Sends a message. The same `idempotencyKey` with the same body and attachments returns the original
 * message, so a retry after a lost answer never posts twice.
 */
export function sendMessage(
  t: Transport,
  id: string,
  idempotencyKey: string,
  body: string,
  attachmentIds: string[] = [],
  threadRootId?: string | null,
  mentions?: SendMentions
): Promise<Message> {
  const payload: {
    body: string;
    attachmentIds?: string[];
    threadRootId?: string;
    mentionUserIds?: string[];
    hasMentionAll?: boolean;
  } = { body };
  if (attachmentIds.length > 0) payload.attachmentIds = attachmentIds;
  if (threadRootId !== undefined && threadRootId !== null) payload.threadRootId = threadRootId;
  if (mentions) {
    if (mentions.mentionUserIds.length > 0) payload.mentionUserIds = mentions.mentionUserIds;
    if (mentions.hasMentionAll) payload.hasMentionAll = true;
  }
  return t.request<Message>({
    method: 'POST',
    path: `/v1/conversations/${enc(id)}/messages`,
    headers: { 'Idempotency-Key': idempotencyKey },
    body: payload,
  });
}

/** One page of messages, always ascending by `seq`. Give at most one of the three positions. */
export function listMessages(
  t: Transport,
  id: string,
  position: { afterSeq?: number; beforeSeq?: number; cursor?: string; limit?: number } = {},
  signal?: AbortSignal
): Promise<MessagePage> {
  const params = new URLSearchParams();
  if (position.afterSeq !== undefined) params.set('afterSeq', String(position.afterSeq));
  if (position.beforeSeq !== undefined) params.set('beforeSeq', String(position.beforeSeq));
  if (position.cursor !== undefined) params.set('cursor', position.cursor);
  if (position.limit !== undefined) params.set('limit', String(position.limit));
  const query = params.toString();
  return t.request<MessagePage>({
    method: 'GET',
    path: `/v1/conversations/${enc(id)}/messages${query ? `?${query}` : ''}`,
    signal,
  });
}

export function markRead(t: Transport, id: string, lastReadSeq: number): Promise<ReadState> {
  return t.request<ReadState>({
    method: 'PUT',
    path: `/v1/conversations/${enc(id)}/read`,
    body: { lastReadSeq },
  });
}

/** A short-lived presigned GET for an attachment of a message in conversation `id`. */
export function getAttachmentDownload(t: Transport, id: string, blobId: string): Promise<AttachmentDownload> {
  return t.request<AttachmentDownload>({
    method: 'GET',
    path: `/v1/conversations/${enc(id)}/attachments/${enc(blobId)}/download`,
  });
}
