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
