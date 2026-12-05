import { useMutation } from '@tanstack/react-query';
import { type Conversation, updateConversationSettings } from '../../../api/clients/chat';
import { chatKeys, useChatQueryClient } from '../../../api/queries/chatKeys';
import { useFeatureTransport, useSessionEpoch } from '../../../api/RuntimeProvider';

/**
 * W2-13: sets "new members can see chat history" for one channel. On success the list row takes the
 * server's answer, so the switch and the timeline notice agree without waiting for the event.
 */
export function useSetHistoryVisibility(conversationId: string) {
  const transport = useFeatureTransport('chat');
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();
  return useMutation<Conversation, Error, boolean>(
    {
      mutationFn: (historyVisibleToNewMembers) =>
        updateConversationSettings(transport, conversationId, historyVisibleToNewMembers),
      onSuccess: (conv) => {
        queryClient.setQueryData<Conversation[]>(chatKeys.conversations(epoch), (prev) =>
          prev?.map((c) => (c.id === conv.id ? { ...c, ...conv } : c))
        );
      },
    },
    queryClient
  );
}
