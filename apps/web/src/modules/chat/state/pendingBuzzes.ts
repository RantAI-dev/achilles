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

/**
 * Live pending-buzz deltas that arrive while a route-24 reload is in flight. The reload applies
 * them on top of the fetched list so a `message.buzzed` that raced the GET is not lost and an ack
 * that raced it is not undone.
 */
export interface PendingBuzzReloadDelta {
  /** Entries from viewer `message.buzzed` events, in arrival order, by buzz id. */
  added: PendingBuzz[];
  /** Buzz ids removed by viewer `message.buzz_acknowledged` events. */
  removedBuzzIds: Set<string>;
  /** Conversation ids dropped by `conversation.left`; their fetched rows are dropped too. */
  leftConversationIds: Set<string>;
}

export function createPendingBuzzReloadDelta(): PendingBuzzReloadDelta {
  return { added: [], removedBuzzIds: new Set(), leftConversationIds: new Set() };
}

/** Records a viewer `message.buzzed` event that arrived while a reload was in flight. */
export function recordLiveBuzzed(
  delta: PendingBuzzReloadDelta,
  event: MessageBuzzedEvent,
  viewerId: string
): void {
  if (event.recipientId !== viewerId) return;
  delta.removedBuzzIds.delete(event.buzzId);
  if (delta.leftConversationIds.has(event.conversationId)) return;
  if (delta.added.some((item) => item.buzzId === event.buzzId)) return;
  delta.added.push({
    buzzId: event.buzzId,
    conversationId: event.conversationId,
    messageId: event.messageId,
    senderId: event.senderId,
    preview: event.preview,
    createdAt: event.createdAt,
  });
}

/** Records a viewer `message.buzz_acknowledged` event that arrived while a reload was in flight. */
export function recordLiveBuzzAcknowledged(
  delta: PendingBuzzReloadDelta,
  event: MessageBuzzAcknowledgedEvent,
  viewerId: string
): void {
  if (event.userId !== viewerId) return;
  delta.added = delta.added.filter((item) => item.buzzId !== event.buzzId);
  delta.removedBuzzIds.add(event.buzzId);
}

/** Records a `conversation.left` (only ever delivered to the leaver) mid-reload. */
export function recordLiveConversationLeft(
  delta: PendingBuzzReloadDelta,
  conversationId: string
): void {
  delta.added = delta.added.filter((item) => item.conversationId !== conversationId);
  delta.leftConversationIds.add(conversationId);
}

/**
 * Pure merge of live mid-reload deltas onto the fetched route-24 list: acknowledged and left
 * conversation rows are dropped first, then recorded additions not already in the list are
 * prepended newest first (the same order live events produced in the cache).
 */
export function mergeReloadWithDeltas(
  fetched: PendingBuzz[],
  delta: PendingBuzzReloadDelta
): PendingBuzz[] {
  const kept = fetched.filter(
    (item) =>
      !delta.removedBuzzIds.has(item.buzzId) && !delta.leftConversationIds.has(item.conversationId)
  );
  const keptIds = new Set(kept.map((item) => item.buzzId));
  const additions = delta.added.filter((item) => !keptIds.has(item.buzzId));
  if (additions.length === 0 && kept.length === fetched.length) return fetched;
  return [...additions.slice().reverse(), ...kept];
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
  isStopped: () => boolean,
  delta?: PendingBuzzReloadDelta
): Promise<void> {
  try {
    const list = await fetchPendingBuzzesUpTo(transport, MAX_SESSION_PENDING_BUZZES);
    if (isStopped()) return;
    queryClient.setQueryData<PendingBuzz[]>(
      pendingBuzzesQueryKey(epoch),
      delta ? mergeReloadWithDeltas(list, delta) : list
    );
  } catch {
    // Mark the cache stale so the next mount refetches instead of keeping only the live events.
    void queryClient.invalidateQueries({ queryKey: pendingBuzzesQueryKey(epoch) });
  }
}

export interface PendingBuzzReloadScope {
  /** The delta of the reload currently in flight, or `null`; the frame handler records into it. */
  current: () => PendingBuzzReloadDelta | null;
  /** Runs one reload; live events that race it are merged on top of the fetched list. */
  run: (
    transport: Transport,
    queryClient: QueryClient,
    epoch: number,
    isStopped: () => boolean
  ) => Promise<void>;
}

/**
 * Coordinates reloads with the live WS events: while a reload runs, `message.buzzed`,
 * `message.buzz_acknowledged` and `conversation.left` handlers record into its delta so the
 * fetched route-24 list can be reconciled instead of overwriting those events.
 */
export function createPendingBuzzReloadScope(): PendingBuzzReloadScope {
  let active: PendingBuzzReloadDelta | null = null;
  return {
    current: () => active,
    async run(transport, queryClient, epoch, isStopped) {
      const delta = createPendingBuzzReloadDelta();
      active = delta;
      try {
        await reloadPendingBuzzes(transport, queryClient, epoch, isStopped, delta);
      } finally {
        if (active === delta) active = null;
      }
    },
  };
}
