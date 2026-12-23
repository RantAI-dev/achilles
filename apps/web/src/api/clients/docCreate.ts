import type { Transport } from '../http';
import type { components } from '../schema.gen';

export type ChatDocResponse = components['schemas']['ChatDocResponse'];
export type CreateChatDocRequest = components['schemas']['CreateChatDocRequest'];

/**
 * Creates an empty Doc in the caller's My Drive that the members of the chat can edit. A repeat
 * with the same `idempotencyKey` answers the Doc the first call made.
 */
export function createDocFromChat(
  t: Transport,
  conversationId: string,
  body: CreateChatDocRequest,
  idempotencyKey?: string,
): Promise<ChatDocResponse> {
  return t.request<ChatDocResponse>({
    method: 'POST',
    path: `/v1/conversations/${encodeURIComponent(conversationId)}/docs`,
    body,
    headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
  });
}

/**
 * The Markdown file of a Doc, as text: images are their alt text and comments are left out. The
 * caller names the file it saves (`<title>.md`).
 */
export function exportDocMarkdown(t: Transport, assetId: string): Promise<string> {
  return t.request<string>({
    method: 'GET',
    path: `/v1/docs/${encodeURIComponent(assetId)}/markdown`,
    responseType: 'text',
  });
}
