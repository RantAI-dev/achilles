import type { QueryClient } from '@tanstack/react-query';
import type { Conversation, Member } from '../../api/clients/chat';
import { chatKeys } from '../../api/queries/chatKeys';

/**
 * An external person's display name from the chat cache, never fetched: the peer of a cached
 * dm, then a cached member list. The workspace roster holds only the caller's own org, so a
 * callee from another org is named only here.
 */
export function cachedNameOf(client: QueryClient, epoch: number, userId: string): string | null {
  const conversations = client.getQueryData<Conversation[]>(chatKeys.conversations(epoch)) ?? [];
  for (const conversation of conversations) {
    if (conversation.peer?.userId === userId && conversation.peer.displayName) {
      return conversation.peer.displayName;
    }
  }
  for (const conversation of conversations) {
    const members = client.getQueryData<Member[]>(chatKeys.members(epoch, conversation.id)) ?? [];
    const member = members.find((m) => m.userId === userId);
    if (member?.displayName) return member.displayName;
  }
  return null;
}
