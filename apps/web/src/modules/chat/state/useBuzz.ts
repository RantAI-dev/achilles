import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { toast } from 'sonner';
import { useAccess } from '../../../api/AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../../../api/RuntimeProvider';
import type { Member } from '../../../api/clients/chat';
import {
  ackBuzz,
  buzzMessage,
  listBuzzes,
  type Buzz,
  type BuzzTargetBody,
  type PendingBuzz,
} from '../../../api/clients/chatBuzz';
import { formatMutationError } from '../../../api/errors';
import { chatKeys, useChatQueryClient } from '../../../api/queries/chatKeys';
import { useSession } from '../../../auth/SessionContext';
import { defaultIdempotencyKey } from './messagePatches';
import {
  buzzReceiptsQueryKey,
  fetchPendingBuzzesUpTo,
  MAX_SESSION_PENDING_BUZZES,
  pendingBuzzesQueryKey,
} from './pendingBuzzes';
import { refreshIfArchived } from './archivedRefresh';
import { useChatSelfUserId } from './useChat';

export function usePendingBuzzes(): {
  pending: PendingBuzz[];
  acknowledge: (conversationId: string, messageId: string) => Promise<void>;
} {
  const transport = useFeatureTransport('chat');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();
  const chatAllowed = canAccess('chat');

  const query = useQuery<PendingBuzz[]>(
    {
      queryKey: pendingBuzzesQueryKey(epoch),
      queryFn: ({ signal }) => fetchPendingBuzzesUpTo(transport, MAX_SESSION_PENDING_BUZZES, signal),
      enabled: chatAllowed,
      staleTime: Infinity,
      refetchOnWindowFocus: false,
    },
    queryClient
  );

  const acknowledge = useCallback(
    async (conversationId: string, messageId: string): Promise<void> => {
      if (!conversationId || !messageId) return;
      try {
        await ackBuzz(transport, conversationId, messageId);
        queryClient.setQueryData<PendingBuzz[]>(pendingBuzzesQueryKey(epoch), (prev) =>
          prev
            ? prev.filter(
                (item) => !(item.conversationId === conversationId && item.messageId === messageId)
              )
            : prev
        );
      } catch (err) {
        toast.error(formatMutationError(err));
      }
    },
    [transport, queryClient, epoch]
  );

  return {
    pending: query.data ?? [],
    acknowledge,
  };
}

export function useBuzzActions(conversationId: string): {
  /** Resolves `true` when the buzz was sent, `false` when it failed (already toasted). */
  buzz: (messageId: string, target: BuzzTargetBody) => Promise<boolean>;
} {
  const transport = useFeatureTransport('chat');
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();

  const buzz = useCallback(
    async (messageId: string, target: BuzzTargetBody): Promise<boolean> => {
      if (!conversationId || !messageId) return false;
      try {
        await buzzMessage(transport, conversationId, messageId, target, defaultIdempotencyKey());
        void queryClient.invalidateQueries({
          queryKey: buzzReceiptsQueryKey(epoch, conversationId, messageId),
          refetchType: 'active',
        });
        return true;
      } catch (err) {
        refreshIfArchived(err, queryClient, epoch);
        toast.error(formatMutationError(err));
        return false;
      }
    },
    [transport, queryClient, epoch, conversationId]
  );

  return useMemo(() => ({ buzz }), [buzz]);
}

export function useBuzzReceipts(
  conversationId: string,
  messageId: string,
  open: boolean
): { buzzes: Buzz[]; loading: boolean } {
  const transport = useFeatureTransport('chat');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();
  const chatAllowed = canAccess('chat');

  const query = useQuery<Buzz[]>(
    {
      queryKey: buzzReceiptsQueryKey(epoch, conversationId, messageId),
      queryFn: async ({ signal }) =>
        (await listBuzzes(transport, conversationId, messageId, signal)).data,
      enabled: Boolean(conversationId && messageId) && open && chatAllowed,
      refetchOnWindowFocus: false,
    },
    queryClient
  );

  return {
    buzzes: query.data ?? [],
    loading: open ? query.isLoading : false,
  };
}

export function useMentionCandidates(
  conversationId: string
): { userId: string; displayName: string; isExternal: boolean }[] {
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();
  const { me } = useSession();
  const syncSelfUserId = useChatSelfUserId();
  const viewerId = syncSelfUserId || me?.user.id || '';

  const membersQuery = useQuery<Member[]>(
    {
      queryKey: chatKeys.members(epoch, conversationId),
      queryFn: () => [],
      enabled: false,
    },
    queryClient
  );

  return useMemo(() => {
    const members = membersQuery.data ?? [];
    return members
      .filter((m) => m.isActive && m.userId !== viewerId)
      .map((m) => ({
        userId: m.userId,
        displayName: m.displayName,
        isExternal: m.isExternal,
      }));
  }, [membersQuery.data, viewerId]);
}
