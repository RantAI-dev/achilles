import type { Transport } from '../http';
import type { components } from '../schema.gen';
import type { Message } from './chat';

export type CardView = components['schemas']['CardView'];
export type CardField = components['schemas']['CardField'];
export type CardAction = components['schemas']['CardAction'];
export type CardActionStyle = components['schemas']['CardActionStyle'];
export type SystemInfo = components['schemas']['SystemInfo'];

const enc = encodeURIComponent;

/** Posts a card message of a client-creatable type (docs/chat.md route 26). */
export function postCard(
  transport: Transport,
  conversationId: string,
  cardType: string,
  input: unknown,
  idempotencyKey: string
): Promise<Message> {
  return transport.request<Message>({
    method: 'POST',
    path: `/v1/conversations/${enc(conversationId)}/cards`,
    headers: { 'Idempotency-Key': idempotencyKey },
    body: { cardType, input },
  });
}

/** Applies one action to a card message (docs/chat.md route 27). An unchanged card answers 200 with no write. */
export function cardAction(
  transport: Transport,
  conversationId: string,
  messageId: string,
  actionId: string,
  value?: unknown
): Promise<Message> {
  const body: { actionId: string; value?: unknown } = { actionId };
  if (value !== undefined) body.value = value;
  return transport.request<Message>({
    method: 'POST',
    path: `/v1/conversations/${enc(conversationId)}/messages/${enc(messageId)}/card-actions`,
    body,
  });
}

/** Removes a member from an external group (docs/chat.md route 25). */
export function removeMember(
  transport: Transport,
  conversationId: string,
  userId: string
): Promise<void> {
  return transport.request<void>({
    method: 'DELETE',
    path: `/v1/conversations/${enc(conversationId)}/members/${enc(userId)}`,
  });
}
