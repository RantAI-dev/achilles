import type { Transport } from '../http';
import type { components } from '../schema.gen';

/** The admin Chats list (docs/chat.md "W2-11 additions"): metadata only, never a message or a preview. */
export type AdminConversation = components['schemas']['AdminConversationResponse'];
export type AdminChatState = components['schemas']['AdminChatStateResponse'];
export type AdminConversationPage = components['schemas']['AdminConversationPageResponse'];

const enc = encodeURIComponent;

/** One page of the channels of the caller's org in one state, newest first. `limit` defaults to 50. */
export function listAdminConversations(
  t: Transport,
  state: AdminChatState,
  cursor?: string | null,
  signal?: AbortSignal
): Promise<AdminConversationPage> {
  const cursorPart = cursor ? `&cursor=${enc(cursor)}` : '';
  return t.request<AdminConversationPage>({
    method: 'GET',
    path: `/v1/admin/conversations?state=${state}&limit=50${cursorPart}`,
    signal,
  });
}

/** Restores a dissolved channel: archived, with no members (docs/chat.md). Answers 204. */
export function restoreConversation(t: Transport, id: string): Promise<void> {
  return t.request<void>({ method: 'POST', path: `/v1/admin/conversations/${enc(id)}/restore` });
}

/** Makes an eligible member the owner of a channel with no eligible owner. Answers 204. */
export function assignConversationOwner(t: Transport, id: string, userId: string): Promise<void> {
  return t.request<void>({
    method: 'POST',
    path: `/v1/admin/conversations/${enc(id)}/assign-owner`,
    body: { userId },
  });
}
