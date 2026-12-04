import type { QueryClient } from '@tanstack/react-query';
import { listPendingBuzzes, type Buzz, type PendingBuzz } from '../../../api/clients/chatBuzz';
import type { Transport } from '../../../api/http';

export const MAX_SESSION_PENDING_BUZZES = 200;
const PENDING_BUZZ_PAGE_LIMIT = 100;

export interface MessageBuzzedEvent {
  conversationId: string;
  messageId: string;
  senderId: string;
  buzzId: string;
  recipientId: string;
  preview: string | null;
  createdAt: string;
}

export interface MessageBuzzAcknowledgedEvent {
  conversationId: string;
  messageId: string;
  buzzId: string;
  userId: string;
  acknowledgedAt: string;
}

export function pendingBuzzesQueryKey(epoch: number) {
  return ['chat', epoch, 'pendingBuzzes'] as const;
}

export function buzzReceiptsQueryKey(epoch: number, conversationId: string, messageId: string) {
  return ['chat', epoch, 'buzzReceipts', conversationId, messageId] as const;
}

/**
 * Prepends a `message.buzzed` event for `viewerId`, ignoring non-viewer events and duplicates.
 * Returns the exact same array instance when nothing changes.
 */
export function applyBuzzed(
  list: PendingBuzz[],
  event: MessageBuzzedEvent,
  viewerId: string
): PendingBuzz[] {
  if (event.recipientId !== viewerId) return list;
  if (list.some((item) => item.buzzId === event.buzzId)) return list;
  return [
    {
      buzzId: event.buzzId,
      conversationId: event.conversationId,
      messageId: event.messageId,
      senderId: event.senderId,
      preview: event.preview,
      createdAt: event.createdAt,
    },
    ...list,
  ];
}

/**
 * Removes the matching `buzzId` when acknowledged by `viewerId`.
 * Returns the exact same array instance when nothing changes.
 */
export function applyBuzzAcknowledged(
  list: PendingBuzz[],
  event: MessageBuzzAcknowledgedEvent,
  viewerId: string
): PendingBuzz[] {
  if (event.userId !== viewerId) return list;
  if (!list.some((item) => item.buzzId === event.buzzId)) return list;
  return list.filter((item) => item.buzzId !== event.buzzId);
}

/**
 * Removes all pending buzzes for `conversationId`.
 * Returns the exact same array instance when nothing changes.
 */
export function dropConversation(list: PendingBuzz[], conversationId: string): PendingBuzz[] {
  if (!list.some((item) => item.conversationId === conversationId)) return list;
  return list.filter((item) => item.conversationId !== conversationId);
}

/** Patches cached receipt lists for `(conversationId, messageId)` on `message.buzz_acknowledged`. */
export function patchBuzzReceiptsAcknowledged(
  queryClient: QueryClient,
  epoch: number,
  event: MessageBuzzAcknowledgedEvent
): void {
  queryClient.setQueryData<Buzz[]>(
    buzzReceiptsQueryKey(epoch, event.conversationId, event.messageId),
    (prev) => {
      if (!prev) return prev;
      let changed = false;
      const next = prev.map((buzz) => {
        if (buzz.id !== event.buzzId) return buzz;
        const idx = buzz.recipients.findIndex((r) => r.userId === event.userId);
        if (idx === -1 || buzz.recipients[idx].acknowledgedAt === event.acknowledgedAt) {
          return buzz;
        }
        changed = true;
        return {
          ...buzz,
          recipients: buzz.recipients.map((r, i) =>
            i === idx ? { ...r, acknowledgedAt: event.acknowledgedAt } : r
          ),
        };
      });
      return changed ? next : prev;
    }
  );
}

/** Loads pending buzzes via route 24 following `nextCursor` up to `maxEntries` (default 200). */
export async function fetchPendingBuzzesUpTo(
  transport: Transport,
  maxEntries = MAX_SESSION_PENDING_BUZZES,
  signal?: AbortSignal
): Promise<PendingBuzz[]> {
  const out: PendingBuzz[] = [];
  let cursor: string | undefined;
  while (out.length < maxEntries) {
    const remaining = maxEntries - out.length;
    const limit = Math.min(PENDING_BUZZ_PAGE_LIMIT, remaining);
    const page = await listPendingBuzzes(transport, { cursor, limit }, signal);
    for (const item of page.data) {
      out.push(item);
      if (out.length >= maxEntries) break;
    }
    if (page.nextCursor === null || page.data.length === 0) break;
    cursor = page.nextCursor;
  }
  return out;
}

/** Reloads the session pending-buzz list on `ready` or `resync`. */
export async function reloadPendingBuzzes(
  transport: Transport,
  queryClient: QueryClient,
  epoch: number,
  isStopped: () => boolean
): Promise<void> {
  try {
    const list = await fetchPendingBuzzesUpTo(transport, MAX_SESSION_PENDING_BUZZES);
    if (isStopped()) return;
    queryClient.setQueryData<PendingBuzz[]>(pendingBuzzesQueryKey(epoch), list);
  } catch {
    // Transient reconnect failures should not interrupt other resync work.
  }
}
