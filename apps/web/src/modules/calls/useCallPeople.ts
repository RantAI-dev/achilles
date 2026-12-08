import { useCallback } from 'react';
import type { Conversation } from '../../api/clients/chat';
import { chatKeys, useChatQueryClient } from '../../api/queries/chatKeys';
import { useSessionEpoch } from '../../api/RuntimeProvider';
import { useAchilles } from '../../store/AchillesContext';
import type { UserProfile } from '../../types/achilles';

/** Names for a call: people from the workspace roster, group names from the chat cache (never fetched). */
export function useCallPeople() {
  const { users } = useAchilles();
  const epoch = useSessionEpoch();
  const chatQueryClient = useChatQueryClient();

  const userOf = useCallback(
    (userId: string): UserProfile | null => users.find((u) => u.id === userId) ?? null,
    [users]
  );
  const nameOf = useCallback((userId: string) => userOf(userId)?.name ?? 'Someone', [userOf]);
  const groupNameOf = useCallback(
    (conversationId: string) => {
      const conversations = chatQueryClient.getQueryData<Conversation[]>(chatKeys.conversations(epoch));
      return conversations?.find((c) => c.id === conversationId)?.name || 'Group call';
    },
    [chatQueryClient, epoch]
  );

  return { userOf, nameOf, groupNameOf };
}
