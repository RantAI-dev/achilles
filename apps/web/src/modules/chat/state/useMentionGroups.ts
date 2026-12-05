import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { listUserGroups } from '../../../api/clients/userGroups';
import { useFeatureTransport, useSessionEpoch } from '../../../api/RuntimeProvider';
import { useChatQueryClient } from '../../../api/queries/chatKeys';
import type { MentionGroup } from '../mentionGroups';

const NO_GROUPS: MentionGroup[] = [];

/**
 * The user groups an `@handle` mention can name (W2-12). Guests get nothing: the server refuses
 * the list to them, and a group they cannot see stays plain text. Cached for a minute, so a group
 * created in another tab shows up shortly.
 */
export function useMentionGroups(enabled: boolean): MentionGroup[] {
  const transport = useFeatureTransport('chat');
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();

  const query = useQuery<MentionGroup[]>(
    {
      queryKey: ['chat', 'mention-groups', epoch],
      queryFn: async ({ signal }) => {
        const groups = await listUserGroups(transport, signal);
        return groups.map((g) => ({ groupId: g.id, handle: g.handle, memberCount: g.memberCount }));
      },
      enabled,
      staleTime: 60_000,
      refetchOnWindowFocus: false,
    },
    queryClient
  );

  return useMemo(() => (enabled ? (query.data ?? NO_GROUPS) : NO_GROUPS), [enabled, query.data]);
}

/**
 * The `groupId` to `@handle` lookup for the group chips in `messages` (W2-12). The list is fetched
 * only when a message mentions a group, and never for a guest, who sees `@handle` as text.
 */
export function useGroupHandleLookup(
  messages: readonly { mentionGroupIds?: readonly string[] }[],
  isGuest: boolean
): (groupId: string) => string | null {
  const hasGroupMentions = useMemo(
    () => messages.some((m) => (m.mentionGroupIds?.length ?? 0) > 0),
    [messages]
  );
  const groups = useMentionGroups(!isGuest && hasGroupMentions);
  return useMemo(() => {
    const handles = new Map(groups.map((g) => [g.groupId, g.handle] as const));
    return (groupId: string): string | null => handles.get(groupId) ?? null;
  }, [groups]);
}
