import type { QueryClient } from '@tanstack/react-query';
import { createFallbackQueryClient, useFeatureQueryClient } from './queryClients';

/** Notification Center query keys; the session epoch isolates one persona's cache from the next. */
export const notificationKeys = {
  lists: (epoch: number) => ['notifications', epoch, 'list'] as const,
  list: (epoch: number, unreadOnly = false) =>
    ['notifications', epoch, 'list', unreadOnly] as const,
  unreadCount: (epoch: number) => ['notifications', epoch, 'unreadCount'] as const,
  settings: (epoch: number) => ['notifications', epoch, 'settings'] as const,
};

export const notificationQueryClient = createFallbackQueryClient('notifications');

export function useNotificationQueryClient(): QueryClient {
  return useFeatureQueryClient(notificationQueryClient);
}
