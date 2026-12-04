import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { useAccess } from '../AccessProvider';
import { listAdminUsers, type AdminUserResponse } from '../clients/adminUsers';
import {
  assignConversationOwner,
  listAdminConversations,
  restoreConversation,
  type AdminChatState,
} from '../clients/adminChats';
import { unarchiveConversation } from '../clients/chat';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import { dirKeys, useDirectoryQueryClient } from './queryKeys';

/** Pages of the admin Chats list for one state. `fetchNextPage` loads the next cursor. */
export function useAdminConversations(state: AdminChatState) {
  const transport = useFeatureTransport('admin.chats');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useDirectoryQueryClient();

  return useInfiniteQuery(
    {
      queryKey: [...dirKeys.adminChats(epoch), state],
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) => listAdminConversations(transport, state, pageParam, signal),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      enabled: canAccess('admin.chats'),
    },
    queryClient
  );
}

/**
 * Every org member, for the assign-owner picker; the dialog keeps the eligible ones (active, not guests).
 * Its own key: the Users tab caches the same list under another shape.
 */
export function useAssignableUsers(enabled: boolean) {
  const transport = useFeatureTransport('admin.chats');
  const epoch = useSessionEpoch();
  const queryClient = useDirectoryQueryClient();

  return useQuery<AdminUserResponse[]>(
    {
      queryKey: [...dirKeys.adminChats(epoch), 'users'],
      queryFn: ({ signal }) => listAdminUsers(transport, signal),
      enabled,
    },
    queryClient
  );
}

/** Restore, assign-owner and unarchive from the admin Chats tab. Each refetches every state's list. */
export function useAdminChatActions() {
  const transport = useFeatureTransport('admin.chats');
  const epoch = useSessionEpoch();
  const queryClient = useDirectoryQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: dirKeys.adminChats(epoch) });

  const restore = useMutation<void, Error, string>(
    { mutationFn: (id) => restoreConversation(transport, id), onSuccess: refresh },
    queryClient
  );
  const assignOwner = useMutation<void, Error, { id: string; userId: string }>(
    {
      mutationFn: ({ id, userId }) => assignConversationOwner(transport, id, userId),
      onSuccess: refresh,
    },
    queryClient
  );
  const unarchive = useMutation<void, Error, string>(
    { mutationFn: (id) => unarchiveConversation(transport, id), onSuccess: refresh },
    queryClient
  );

  return { restore, assignOwner, unarchive };
}
