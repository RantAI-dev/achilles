import { useCallback } from 'react';
import type { Conversation } from '../../api/clients/chat';
import { chatKeys, useChatQueryClient } from '../../api/queries/chatKeys';
import { useSessionEpoch } from '../../api/RuntimeProvider';
import { getInitials } from '../../lib/initials';
import { useAchilles } from '../../store/AchillesContext';
import type { UserProfile } from '../../types/achilles';
import { cachedNameOf } from './callPeople';

/** Names for a call: people from the workspace roster, then the chat cache (never fetched). */
export function useCallPeople() {
  const { users } = useAchilles();
  const epoch = useSessionEpoch();
  const chatQueryClient = useChatQueryClient();

  const externalNameOf = useCallback(
    (userId: string) => cachedNameOf(chatQueryClient, epoch, userId),
    [chatQueryClient, epoch]
  );
  const userOf = useCallback(
    (userId: string): UserProfile | null => {
      const rosterUser = users.find((u) => u.id === userId);
      if (rosterUser) return rosterUser;
      // No roster row outside the caller's org: the cached display name is all an avatar needs.
      const name = externalNameOf(userId);
      if (!name) return null;
      return {
        id: userId,
        name,
        initials: getInitials(name),
        role: '',
        orgRole: 'guest',
        departmentId: '',
        departmentName: '',
        email: '',
        timezone: '',
        workingHours: '',
        status: 'available',
        avatarColor: '#64748B',
      };
    },
    [users, externalNameOf]
  );
  const nameOf = useCallback(
    (userId: string) => userOf(userId)?.name ?? 'Someone',
    [userOf]
  );
  const groupNameOf = useCallback(
    (conversationId: string) => {
      const conversations = chatQueryClient.getQueryData<Conversation[]>(chatKeys.conversations(epoch));
      return conversations?.find((c) => c.id === conversationId)?.name || 'Group call';
    },
    [chatQueryClient, epoch]
  );

  return { userOf, nameOf, groupNameOf };
}
