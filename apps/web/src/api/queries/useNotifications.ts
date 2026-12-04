import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  type InfiniteData,
} from '@tanstack/react-query';
import { useEffect } from 'react';
import { useAccess } from '../AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  getNotificationSettings,
  getUnreadNotificationCount,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  putNotificationSettings,
  type NotificationPageResponse,
  type NotificationResponse,
  type NotificationSettingsResponse,
  type UnreadCountResponse,
  type UpdateNotificationSettingsRequest,
} from '../clients/notifications';
import { notificationKeys, useNotificationQueryClient } from './notificationKeys';
import {
  compareNotificationsDesc,
  isOccurredAtAtOrBefore,
  markNotificationsReadInPages,
  type NotificationPagesData,
} from './notificationSync';

const DEFAULT_PAGE_LIMIT = 30;
const MAX_TIMEOUT_MS = 2_147_483_647;

export function flattenNotificationPages(
  data: InfiniteData<NotificationPageResponse, string | null> | undefined
): NotificationResponse[] {
  if (!data) return [];
  const seen = new Set<string>();
  const out: NotificationResponse[] = [];
  for (const page of data.pages) {
    for (const item of page.data) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

export function newestLoadedOccurredAt(items: readonly NotificationResponse[]): string | null {
  if (items.length === 0) return null;
  let newest = items[0];
  for (let i = 1; i < items.length; i += 1) {
    if (compareNotificationsDesc(items[i], newest) < 0) {
      newest = items[i];
    }
  }
  return newest.occurredAt;
}

export function useNotificationsList(options?: {
  unreadOnly?: boolean;
  limit?: number;
  enabled?: boolean;
}) {
  const transport = useFeatureTransport('notifications');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useNotificationQueryClient();
  const unreadOnly = options?.unreadOnly ?? false;
  const limit = options?.limit ?? DEFAULT_PAGE_LIMIT;

  return useInfiniteQuery<
    NotificationPageResponse,
    Error,
    NotificationPagesData,
    ReturnType<typeof notificationKeys.list>,
    string | null
  >(
    {
      queryKey: notificationKeys.list(epoch, unreadOnly),
      initialPageParam: null,
      queryFn: ({ pageParam, signal }) =>
        listNotifications(
          transport,
          { limit, cursor: pageParam ?? undefined, unreadOnly },
          signal
        ),
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
      enabled: (options?.enabled ?? true) && canAccess('notifications'),
    },
    queryClient
  );
}

export function useUnreadNotificationCount(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('notifications');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useNotificationQueryClient();

  return useQuery<UnreadCountResponse>(
    {
      queryKey: notificationKeys.unreadCount(epoch),
      queryFn: ({ signal }) => getUnreadNotificationCount(transport, signal),
      enabled: (options?.enabled ?? true) && canAccess('notifications'),
    },
    queryClient
  );
}

export function useMarkNotificationRead() {
  const transport = useFeatureTransport('notifications');
  const epoch = useSessionEpoch();
  const queryClient = useNotificationQueryClient();

  return useMutation<void, Error, string>(
    {
      mutationFn: (id) => markNotificationRead(transport, id),
      onSuccess: (_data, id) => {
        const listData = queryClient.getQueryData<NotificationPagesData>(
          notificationKeys.list(epoch, false)
        );
        const target = listData?.pages.flatMap((p) => p.data).find((item) => item.id === id);
        const wasUnread = target ? !target.isRead : false;

        if (wasUnread) {
          queryClient.setQueryData<UnreadCountResponse>(
            notificationKeys.unreadCount(epoch),
            (prev) => (prev ? { unreadCount: Math.max(0, prev.unreadCount - 1) } : prev)
          );
        }

        const readAtIso = new Date().toISOString();
        for (const unreadOnly of [false, true] as const) {
          queryClient.setQueryData<NotificationPagesData>(
            notificationKeys.list(epoch, unreadOnly),
            (prev) =>
              markNotificationsReadInPages(prev, (n) => n.id === id, readAtIso, unreadOnly)
          );
        }
      },
    },
    queryClient
  );
}

export function useMarkAllNotificationsRead() {
  const transport = useFeatureTransport('notifications');
  const epoch = useSessionEpoch();
  const queryClient = useNotificationQueryClient();

  return useMutation<UnreadCountResponse, Error, string | null>(
    {
      mutationFn: (upToOccurredAt) => markAllNotificationsRead(transport, upToOccurredAt),
      onSuccess: (res, upToOccurredAt) => {
        queryClient.setQueryData<UnreadCountResponse>(
          notificationKeys.unreadCount(epoch),
          res
        );
        const readAtIso = new Date().toISOString();
        for (const unreadOnly of [false, true] as const) {
          queryClient.setQueryData<NotificationPagesData>(
            notificationKeys.list(epoch, unreadOnly),
            (prev) =>
              markNotificationsReadInPages(
                prev,
                (n) => isOccurredAtAtOrBefore(n.occurredAt, upToOccurredAt),
                readAtIso,
                unreadOnly
              )
          );
        }
      },
    },
    queryClient
  );
}

export function useNotificationSettings(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('notifications');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useNotificationQueryClient();

  const query = useQuery<NotificationSettingsResponse>(
    {
      queryKey: notificationKeys.settings(epoch),
      queryFn: ({ signal }) => getNotificationSettings(transport, signal),
      enabled: (options?.enabled ?? true) && canAccess('notifications'),
    },
    queryClient
  );

  const isDndActive = query.data?.isDndActive ?? false;
  const dndEndsAt = query.data?.dndEndsAt ?? null;

  useEffect(() => {
    if (!isDndActive || !dndEndsAt) return;
    const endsMs = Date.parse(dndEndsAt);
    if (Number.isNaN(endsMs)) return;
    const delayMs = endsMs - Date.now();
    if (delayMs <= 0) {
      void queryClient.invalidateQueries({ queryKey: notificationKeys.settings(epoch) });
      return;
    }
    // setTimeout cannot wait past MAX_TIMEOUT_MS, so a DND end further out is reached in hops:
    // each hop is clamped to MAX_TIMEOUT_MS and rescheduled until the end time has passed.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const delayMs = Math.min(endsMs - Date.now() + 50, MAX_TIMEOUT_MS);
      timer = setTimeout(() => {
        if (Date.now() >= endsMs) {
          void queryClient.invalidateQueries({ queryKey: notificationKeys.settings(epoch) });
        } else {
          schedule();
        }
      }, delayMs);
    };
    schedule();
    return () => clearTimeout(timer);
  }, [isDndActive, dndEndsAt, queryClient, epoch]);

  return query;
}

export function useUpdateNotificationSettings() {
  const transport = useFeatureTransport('notifications');
  const epoch = useSessionEpoch();
  const queryClient = useNotificationQueryClient();

  return useMutation<NotificationSettingsResponse, Error, UpdateNotificationSettingsRequest>(
    {
      mutationFn: (body) => putNotificationSettings(transport, body),
      onSuccess: (updated) => {
        queryClient.setQueryData<NotificationSettingsResponse>(
          notificationKeys.settings(epoch),
          updated
        );
      },
    },
    queryClient
  );
}
