import { randomUuid } from '../../lib/randomUuid';
import type { Transport } from '../http';
import type { components } from '../schema.gen';
import { fetchAllPages } from './pages';

export type ConversationKind = components['schemas']['ConversationKind'];

export type Message = components['schemas']['MessageResponse'];
/** A quote summary the server computed for one reader (W2-17); all fields but `isAvailable` are `null` when unavailable. */
export type QuotedMessage = components['schemas']['QuotedMessageResponse'];
export type MessagePreview = components['schemas']['MessagePreviewResponse'];
export type Conversation = components['schemas']['ConversationResponse'];
export type Attachment = components['schemas']['AttachmentResponse'];
export type Member = components['schemas']['MemberResponse'];
export type ReadState = components['schemas']['MarkReadResponse'];
export type MessagePage = Omit<components['schemas']['MessagePageResponse'], 'data'> & {
  data: Message[];
};
export type CreateConversationRequest = components['schemas']['CreateConversationRequest'];
export type AttachmentDownload = components['schemas']['DownloadBlobResponse'];
export type MemberRole = components['schemas']['MemberRole'];
export type ChangeMemberRoleRequest = components['schemas']['ChangeMemberRoleRequest'];
export type TransferOwnershipRequest = components['schemas']['TransferOwnershipRequest'];
export type LeaveConversationRequest = components['schemas']['LeaveConversationRequest'];
export type UpdateConversationSettingsRequest = components['schemas']['HistorySettingRequest'];
/** The roles a caller can set with `setMemberRole`; `owner` moves only by transfer, leave or deactivation. */
export type MemberRoleChange = Exclude<MemberRole, 'owner'>;

export interface SendMentions {
  mentionUserIds: string[];
  hasMentionAll: boolean;
  /** User groups named by `@GroupName` (W2-12). The server resolves them to members. */
  mentionGroupIds?: string[];
}

const enc = encodeURIComponent;

/** Every conversation the caller belongs to (docs/chat.md route 1), all pages, in server order. */
export function listConversations(t: Transport, signal?: AbortSignal): Promise<Conversation[]> {
  return fetchAllPages<Conversation>(t, '/v1/conversations', 200, signal);
}

export function getConversation(t: Transport, id: string, signal?: AbortSignal): Promise<Conversation> {
  return t.request<Conversation>({ method: 'GET', path: `/v1/conversations/${enc(id)}`, signal });
}

/**
 * Creates a channel, or opens the caller's dm or ext_dm with `userId` (201 new, 200 existing). A channel
 * sends an `Idempotency-Key`: a fresh one per call, or `idempotencyKey` when a caller retries the same
 * action, so a repeat returns the first channel (W3-32). The key is ignored for dm and ext_dm.
 */
export function createConversation(
  t: Transport,
  body: CreateConversationRequest,
  idempotencyKey?: string
): Promise<Conversation> {
  const headers = body.kind === 'channel' ? { 'Idempotency-Key': idempotencyKey ?? randomUuid() } : undefined;
  return t.request<Conversation>({ method: 'POST', path: '/v1/conversations', headers, body });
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

/**
 * Leaves a channel. The owner must name `transferTo`, the eligible member who becomes the owner
 * (`owner_transfer_required` otherwise). An empty body is the call every other member makes.
 */
export function leaveConversation(t: Transport, id: string, transferTo?: string): Promise<void> {
  const body: LeaveConversationRequest | undefined =
    transferTo !== undefined ? { transferTo } : undefined;
  return t.request<void>({
    method: 'POST',
    path: `/v1/conversations/${enc(id)}/leave`,
    body,
  });
}

/** Archives a group chat (docs/chat.md "W2-10 additions"): owner, admin or org admin. Answers 204. */
export function archiveConversation(t: Transport, id: string): Promise<void> {
  return t.request<void>({ method: 'POST', path: `/v1/conversations/${enc(id)}/archive` });
}

/** Unarchives a group chat. Refused with `409 conflict` while no eligible member is left. Answers 204. */
export function unarchiveConversation(t: Transport, id: string): Promise<void> {
  return t.request<void>({ method: 'POST', path: `/v1/conversations/${enc(id)}/unarchive` });
}

/**
 * Dissolves a group chat (docs/chat.md "W2-11 additions"): the channel owner or an org admin. The roster goes,
 * former members get `conversation.left` with reason `dissolved`. Answers 204; an org admin's restore brings it back.
 */
export function dissolveConversation(t: Transport, id: string): Promise<void> {
  return t.request<void>({ method: 'POST', path: `/v1/conversations/${enc(id)}/dissolve` });
}

/** Removes a member from a channel (route 5, docs/chat.md). Owner or admin only. */
export function removeMember(t: Transport, id: string, userId: string): Promise<void> {
  return t.request<void>({
    method: 'DELETE',
    path: `/v1/conversations/${enc(id)}/members/${enc(userId)}`,
  });
}

/** Sets a member's role to `admin` or `member`. Owner only. Ownership moves through `transferOwnership`. */
export function setMemberRole(
  t: Transport,
  id: string,
  userId: string,
  role: MemberRoleChange
): Promise<Member> {
  const body: ChangeMemberRoleRequest = { role };
  return t.request<Member>({
    method: 'PATCH',
    path: `/v1/conversations/${enc(id)}/members/${enc(userId)}`,
    body,
  });
}

/** W2-13: turns "new members can see chat history" on or off. Owner or admin of a channel. */
export function updateConversationSettings(
  t: Transport,
  id: string,
  historyVisibleToNewMembers: boolean
): Promise<Conversation> {
  const body: UpdateConversationSettingsRequest = { historyVisibleToNewMembers };
  return t.request<Conversation>({
    method: 'PATCH',
    path: `/v1/conversations/${enc(id)}/settings`,
    body,
  });
}

/** Makes `userId` the owner; the caller becomes an admin. Owner only. */
export function transferOwnership(t: Transport, id: string, userId: string): Promise<void> {
  const body: TransferOwnershipRequest = { userId };
  return t.request<void>({
    method: 'POST',
    path: `/v1/conversations/${enc(id)}/transfer-ownership`,
    body,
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
  mentions?: SendMentions,
  replyToMessageId?: string | null
): Promise<Message> {
  const payload: {
    body: string;
    attachmentIds?: string[];
    threadRootId?: string;
    replyToMessageId?: string;
    mentionUserIds?: string[];
    mentionGroupIds?: string[];
    hasMentionAll?: boolean;
  } = { body };
  if (attachmentIds.length > 0) payload.attachmentIds = attachmentIds;
  if (threadRootId !== undefined && threadRootId !== null) payload.threadRootId = threadRootId;
  if (replyToMessageId !== undefined && replyToMessageId !== null) {
    payload.replyToMessageId = replyToMessageId;
  }
  if (mentions) {
    if (mentions.mentionUserIds.length > 0) payload.mentionUserIds = mentions.mentionUserIds;
    if (mentions.mentionGroupIds && mentions.mentionGroupIds.length > 0) {
      payload.mentionGroupIds = mentions.mentionGroupIds;
    }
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
