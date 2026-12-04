import type { QueryClient } from '@tanstack/react-query';
import { useQuery } from '@tanstack/react-query';
import { useLayoutEffect, useState } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { useChatQueryClient } from '../../../api/queries/chatKeys';
import { liveRoomSession } from './liveRoomSession';

/** Most live arrivals kept per room; older markers are dropped (the bubbles have already animated). */
const LIVE_IDS_LIMIT = 200;

/** Query key for message ids that arrived live after the initial load (PR3b bubble animation). */
export function liveIdsKey(epoch: number, conversationId: string) {
  return ['chat', epoch, 'live', conversationId, liveRoomSession(conversationId)] as const;
}

/** Marks a message id as a live arrival; history, pagination and switches never call this. */
export function markMessageLive(
  queryClient: QueryClient,
  epoch: number,
  conversationId: string,
  messageId: string
): void {
  queryClient.setQueryData<string[]>(liveIdsKey(epoch, conversationId), (prev) => {
    const base = prev ?? [];
    if (base.includes(messageId)) return base;
    const next = [...base, messageId];
    return next.length > LIVE_IDS_LIMIT ? next.slice(next.length - LIVE_IDS_LIMIT) : next;
  });
}

/** Drops every live marker after a fresh latest page loads, so a conversation switch never replays. */
export function clearMessageLive(
  queryClient: QueryClient,
  epoch: number,
  conversationId: string
): void {
  queryClient.setQueryData<string[]>(liveIdsKey(epoch, conversationId), []);
}

/** Live-arrival ids for one conversation; an empty set means nothing animates. */
export function useLiveMessageIds(conversationId: string | null | undefined): Set<string> {
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();

  // A room switch starts a new session (see chatNav), so its key is empty on the first render. A
  // remount without a switch (leaving and returning to the chat module) reads the old key, so the
  // first render reports nothing and the layout effect clears the key before the first paint.
  const [mounted, setMounted] = useState(false);
  useLayoutEffect(() => {
    if (conversationId) clearMessageLive(queryClient, epoch, conversationId);
    setMounted(true);
  }, [queryClient, epoch, conversationId]);

  const query = useQuery<string[]>({
    queryKey: liveIdsKey(epoch, conversationId ?? ''),
    queryFn: () => [],
    enabled: Boolean(conversationId) && canAccess('chat'),
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  }, queryClient);

  return new Set(mounted ? (query.data ?? []) : []);
}
