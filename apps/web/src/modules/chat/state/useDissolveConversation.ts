import { useMutation } from '@tanstack/react-query';
import { dissolveConversation } from '../../../api/clients/chat';
import { useFeatureTransport, useSessionEpoch } from '../../../api/RuntimeProvider';
import { chatKeys, useChatQueryClient } from '../../../api/queries/chatKeys';

/**
 * Dissolves a group chat. The caller's room closes through `conversation.left` (reason `dissolved`); the
 * list is refetched here too, so a dropped event still leaves no stale room behind.
 */
export function useDissolveConversation() {
  const transport = useFeatureTransport('chat');
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();

  return useMutation<void, Error, string>(
    {
      mutationFn: (conversationId) => dissolveConversation(transport, conversationId),
      onSuccess: () => queryClient.invalidateQueries({ queryKey: chatKeys.conversations(epoch) }),
    },
    queryClient
  );
}
