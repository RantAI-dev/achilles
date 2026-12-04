import { QueryClient, QueryClientContext } from '@tanstack/react-query';
import { useContext } from 'react';
import { registerStoreReset } from '../../store/resetRegistry';

/** Chat query keys; the session epoch isolates one persona's cache from the next. */
export const chatKeys = {
  all: (epoch: number) => ['chat', epoch] as const,
  /** `Conversation[]`, every page, deduplicated by id, newest activity first. */
  conversations: (epoch: number) => ['chat', epoch, 'conversations'] as const,
  /** `Member[]` of one conversation. */
  members: (epoch: number, id: string) => ['chat', epoch, 'members', id] as const,
  /** `MessageLog` (modules/chat/state/messageLog.ts) of one conversation. */
  messages: (epoch: number, id: string) => ['chat', epoch, 'messages', id] as const,
};

// Fallback client for views mounted without a QueryClientProvider (DOM tests of the shell).
export const chatQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
    },
  },
});

registerStoreReset(() => {
  chatQueryClient.removeQueries({ predicate: (q) => q.queryKey[0] === 'chat' });
});

export function useChatQueryClient(): QueryClient {
  return useContext(QueryClientContext) ?? chatQueryClient;
}
