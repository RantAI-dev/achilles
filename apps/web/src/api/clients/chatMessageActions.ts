import type { Transport } from '../http';
import type { components } from '../schema.gen';
import type { Message, MessagePage } from './chat';

export type Reaction = components['schemas']['ReactionResponse'];
export type ReactionSet = components['schemas']['ReactionSetResponse'];

export type RepliesPage = MessagePage;
export type PinsPage = MessagePage;

const enc = encodeURIComponent;

/** Fetches a single message in a conversation (docs/chat.md route 14). */
export function getMessage(
  t: Transport,
  conversationId: string,
  messageId: string,
  signal?: AbortSignal
): Promise<Message> {
  return t.request<Message>({
    method: 'GET',
    path: `/v1/conversations/${enc(conversationId)}/messages/${enc(messageId)}`,
    signal,
  });
}

/** Lists replies to a thread root ascending by `seq` (docs/chat.md route 15). */
export function listReplies(
  t: Transport,
  conversationId: string,
  rootId: string,
  position: { afterSeq?: number; beforeSeq?: number; cursor?: string; limit?: number } = {},
  signal?: AbortSignal
): Promise<RepliesPage> {
  const params = new URLSearchParams();
  if (position.afterSeq !== undefined) params.set('afterSeq', String(position.afterSeq));
  if (position.beforeSeq !== undefined) params.set('beforeSeq', String(position.beforeSeq));
  if (position.cursor !== undefined) params.set('cursor', position.cursor);
  if (position.limit !== undefined) params.set('limit', String(position.limit));
  const query = params.toString();
  return t.request<RepliesPage>({
    method: 'GET',
    path: `/v1/conversations/${enc(conversationId)}/messages/${enc(rootId)}/replies${query ? `?${query}` : ''}`,
    signal,
  });
}

/** Adds an allowlisted emoji reaction to a message (docs/chat.md route 16). */
export function react(
  t: Transport,
  conversationId: string,
  messageId: string,
  emoji: string
): Promise<ReactionSet> {
  return t.request<ReactionSet>({
    method: 'PUT',
    path: `/v1/conversations/${enc(conversationId)}/messages/${enc(messageId)}/reactions/${enc(emoji)}`,
  });
}

/** Removes the caller's reaction from a message (docs/chat.md route 17). */
export function unreact(
  t: Transport,
  conversationId: string,
  messageId: string,
  emoji: string
): Promise<ReactionSet> {
  return t.request<ReactionSet>({
    method: 'DELETE',
    path: `/v1/conversations/${enc(conversationId)}/messages/${enc(messageId)}/reactions/${enc(emoji)}`,
  });
}

/** Pins a top-level message in a conversation (docs/chat.md route 18). */
export function pin(
  t: Transport,
  conversationId: string,
  messageId: string
): Promise<Message> {
  return t.request<Message>({
    method: 'PUT',
    path: `/v1/conversations/${enc(conversationId)}/messages/${enc(messageId)}/pin`,
  });
}

/** Unpins a message in a conversation (docs/chat.md route 19). */
export function unpin(
  t: Transport,
  conversationId: string,
  messageId: string
): Promise<Message> {
  return t.request<Message>({
    method: 'DELETE',
    path: `/v1/conversations/${enc(conversationId)}/messages/${enc(messageId)}/pin`,
  });
}

/** Lists pinned messages in a conversation ordered newest-pinned first (docs/chat.md route 20). */
export function listPins(
  t: Transport,
  conversationId: string,
  position: { cursor?: string; limit?: number } = {},
  signal?: AbortSignal
): Promise<PinsPage> {
  const params = new URLSearchParams();
  if (position.cursor !== undefined) params.set('cursor', position.cursor);
  if (position.limit !== undefined) params.set('limit', String(position.limit));
  const query = params.toString();
  return t.request<PinsPage>({
    method: 'GET',
    path: `/v1/conversations/${enc(conversationId)}/pins${query ? `?${query}` : ''}`,
    signal,
  });
}
