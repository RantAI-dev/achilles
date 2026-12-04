import { QueryClient, QueryClientContext } from '@tanstack/react-query';
import { useContext } from 'react';
import { registerStoreReset } from '../../store/resetRegistry';

/** Notification Center query keys; the session epoch isolates one persona's cache from the next. */
export const notificationKeys = {
  all: (epoch: number) => ['notifications', epoch] as const,
  lists: (epoch: number) => ['notifications', epoch, 'list'] as const,
  list: (epoch: number, unreadOnly = false) =>
    ['notifications', epoch, 'list', unreadOnly] as const,
  unreadCount: (epoch: number) => ['notifications', epoch, 'unreadCount'] as const,
  settings: (epoch: number) => ['notifications', epoch, 'settings'] as const,
};

// Fallback client for views mounted without a QueryClientProvider (DOM tests of the shell).
export const notificationQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
    },
  },
});

registerStoreReset(() => {
  notificationQueryClient.removeQueries({ predicate: (q) => q.queryKey[0] === 'notifications' });
});

export function useNotificationQueryClient(): QueryClient {
  return useContext(QueryClientContext) ?? notificationQueryClient;
}
