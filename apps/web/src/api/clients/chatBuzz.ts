import type { Transport } from '../http';

export interface BuzzRecipient {
  userId: string;
  isRead: boolean;
  acknowledgedAt: string | null;
}

export interface Buzz {
  id: string;
  conversationId: string;
  messageId: string;
  senderId: string;
  isAll: boolean;
  createdAt: string;
  recipients: BuzzRecipient[];
}

export interface BuzzPage {
  data: Buzz[];
  nextCursor: string | null;
}

export interface PendingBuzz {
  buzzId: string;
  conversationId: string;
  messageId: string;
  senderId: string;
  preview: string | null;
  createdAt: string;
}

export interface PendingBuzzPage {
  data: PendingBuzz[];
  nextCursor: string | null;
}

export interface BuzzAck {
  messageId: string;
  acknowledgedAt: string;
}

export interface BuzzTargetBody {
  recipientIds?: string[];
  isAll?: boolean;
}

const enc = encodeURIComponent;

/** Sends an urgent buzz on a message (docs/chat.md route 21). */
export function buzzMessage(
  transport: Transport,
  conversationId: string,
  messageId: string,
  body: BuzzTargetBody,
  idempotencyKey: string
): Promise<Buzz> {
  return transport.request<Buzz>({
    method: 'POST',
    path: `/v1/conversations/${enc(conversationId)}/messages/${enc(messageId)}/buzzes`,
    headers: { 'Idempotency-Key': idempotencyKey },
    body,
  });
}

/** Lists buzzes and recipient receipts for a message (docs/chat.md route 22). */
export function listBuzzes(
  transport: Transport,
  conversationId: string,
  messageId: string,
  signal?: AbortSignal
): Promise<BuzzPage> {
  return transport.request<BuzzPage>({
    method: 'GET',
    path: `/v1/conversations/${enc(conversationId)}/messages/${enc(messageId)}/buzzes`,
    signal,
  });
}

/** Acknowledges all pending buzzes for the caller on a message (docs/chat.md route 23). */
export function ackBuzz(
  transport: Transport,
  conversationId: string,
  messageId: string
): Promise<BuzzAck> {
  return transport.request<BuzzAck>({
    method: 'PUT',
    path: `/v1/conversations/${enc(conversationId)}/messages/${enc(messageId)}/buzzes/ack`,
  });
}

/** Lists the caller's unacknowledged buzzes newest first (docs/chat.md route 24). */
export function listPendingBuzzes(
  transport: Transport,
  query: { cursor?: string; limit?: number } = {},
  signal?: AbortSignal
): Promise<PendingBuzzPage> {
  const params = new URLSearchParams();
  if (query.cursor !== undefined) params.set('cursor', query.cursor);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const qs = params.toString();
  return transport.request<PendingBuzzPage>({
    method: 'GET',
    path: `/v1/buzzes${qs ? `?${qs}` : ''}`,
    signal,
  });
}
