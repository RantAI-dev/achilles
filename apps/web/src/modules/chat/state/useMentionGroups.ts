import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { listUserGroups } from '../../../api/clients/userGroups';
import { useFeatureTransport, useSessionEpoch } from '../../../api/RuntimeProvider';
import { useChatQueryClient } from '../../../api/queries/chatKeys';
import type { MentionGroup } from '../mentionGroups';

const NO_GROUPS: MentionGroup[] = [];

/**
 * The user groups an `@GroupName` mention can name (W2-12). Guests get nothing: the server refuses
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
        return groups.map((g) => ({ groupId: g.id, name: g.name, memberCount: g.memberCount }));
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
 * The `groupId` to name lookup for the group chips in `messages` (W2-12). The list is fetched only
 * when a message mentions a group, and never for a guest, who sees `@GroupName` as text.
 */
export function useGroupNameLookup(
  messages: readonly { mentionGroupIds?: readonly string[] }[],
  isGuest: boolean
): (groupId: string) => string | null {
  const hasGroupMentions = useMemo(
    () => messages.some((m) => (m.mentionGroupIds?.length ?? 0) > 0),
    [messages]
  );
  const groups = useMentionGroups(!isGuest && hasGroupMentions);
  return useMemo(() => {
    const names = new Map(groups.map((g) => [g.groupId, g.name] as const));
    return (groupId: string): string | null => names.get(groupId) ?? null;
  }, [groups]);
}
