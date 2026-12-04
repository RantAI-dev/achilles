import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  type InfiniteData,
} from '@tanstack/react-query';
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useDocumentVisible } from '../../modules/chat/state/useDocumentVisible';
import { useChatNav } from '../../modules/chat/state/chatNav';
import { useUiStore } from '../../store/uiStore';
import { useAccess } from '../AccessProvider';
import { useFeatureTransport, useRuntime, useSessionEpoch } from '../RuntimeProvider';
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
import { noopWs } from '../ws';
import { notificationKeys, useNotificationQueryClient } from './notificationKeys';
import {
  compareNotificationsDesc,
  createNotificationSync,
  isOccurredAtAtOrBefore,
  markNotificationsReadInPages,
  type NotificationPagesData,
} from './notificationSync';
import type { ActorView } from '../../components/notifications/types';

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
    if (delayMs > MAX_TIMEOUT_MS) return;
    const timer = setTimeout(() => {
      void queryClient.invalidateQueries({ queryKey: notificationKeys.settings(epoch) });
    }, delayMs + 50);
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

/**
 * Mounts one `NotificationSync` per runtime and session epoch while `canAccess('notifications')`
 * is true, updating caches and showing live toasts on incoming notification frames.
 */
export function NotificationSyncBridge({
  resolveActor,
  onOpenNotification,
  children,
}: {
  resolveActor: (actorId: string) => ActorView | null;
  onOpenNotification: (n: NotificationResponse) => void;
  children?: ReactNode;
}) {
  const runtime = useRuntime();
  const { canAccess, route } = useAccess();
  const notifyAllowed = canAccess('notifications');
  const notifyRoute = route('notifications');
  const chatAllowed = canAccess('chat');
  const epoch = useSessionEpoch();
  const queryClient = useNotificationQueryClient();
  const ws = runtime.ws ?? noopWs;

  const { activeConversationId } = useChatNav();
  const activeConversationIdRef = useRef<string | null>(activeConversationId);
  activeConversationIdRef.current = activeConversationId;

  const activeModule = useUiStore((s) => s.activeModule);
  const appMode = useUiStore((s) => s.appMode);
  const inChatRef = useRef(appMode === 'prototype' && activeModule === 'chat');
  inChatRef.current = appMode === 'prototype' && activeModule === 'chat';

  const documentVisible = useDocumentVisible();
  const documentVisibleRef = useRef(documentVisible);
  documentVisibleRef.current = documentVisible;

  const resolveActorRef = useRef(resolveActor);
  resolveActorRef.current = resolveActor;

  const onOpenRef = useRef(onOpenNotification);
  onOpenRef.current = onOpenNotification;

  const sync = useMemo(() => {
    if (!notifyAllowed) return null;
    return createNotificationSync({
      ws,
      queryClient,
      epoch,
      getActiveConversationId: () =>
        inChatRef.current && documentVisibleRef.current
          ? activeConversationIdRef.current
          : null,
      resolveActor: (id) => resolveActorRef.current(id),
      onOpenNotification: (n) => onOpenRef.current(n),
    });
  }, [notifyAllowed, notifyRoute, ws, queryClient, epoch]);

  useEffect(() => {
    if (!sync) return;
    sync.start();
    if (!chatAllowed) {
      ws.connect();
    }
    return () => {
      sync.stop();
      if (!chatAllowed) {
        ws.disconnect();
      }
    };
  }, [sync, ws, chatAllowed]);

  return children ?? null;
}
