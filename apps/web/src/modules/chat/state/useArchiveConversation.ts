import { useMutation } from '@tanstack/react-query';
import { archiveConversation, unarchiveConversation } from '../../../api/clients/chat';
import { useFeatureTransport, useSessionEpoch } from '../../../api/RuntimeProvider';
import { chatKeys, useChatQueryClient } from '../../../api/queries/chatKeys';

/**
 * Archive and unarchive a group chat. Both answer 204, so the list is refetched for the new
 * `archivedAt` and `archivedBy` rather than guessed here; the `conversation.archived` event patches it too.
 */
export function useArchiveConversation() {
  const transport = useFeatureTransport('chat');
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();

  const refetchList = () =>
    queryClient.invalidateQueries({ queryKey: chatKeys.conversations(epoch) });

  const archive = useMutation<void, Error, string>(
    {
      mutationFn: (conversationId) => archiveConversation(transport, conversationId),
      onSuccess: () => refetchList(),
    },
    queryClient
  );

  const unarchive = useMutation<void, Error, string>(
    {
      mutationFn: (conversationId) => unarchiveConversation(transport, conversationId),
      onSuccess: () => refetchList(),
    },
    queryClient
  );

  return { archive, unarchive };
}
