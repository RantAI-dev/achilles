import React, { useCallback, useMemo, useState } from 'react';
import {
  flattenNotificationPages,
  newestLoadedOccurredAt,
  useMarkAllNotificationsRead,
  useMarkNotificationRead,
  useNotificationsList,
  useNotificationSettings,
  useUnreadNotificationCount,
  useUpdateNotificationSettings,
} from '../../api/queries/useNotifications';
import { openNotificationTarget } from '../../lib/notifications/targetNav';
import { usePanelNow } from '../../lib/notifications/usePanelNow';
import { useAchilles } from '../../store/AchillesContext';
import { NotificationCenter } from '../notifications/NotificationCenter';
import type { ActorView, NotificationView } from '../notifications/types';

export const TopBarNotificationCenter: React.FC = () => {
  const [open, setOpen] = useState(false);
  const { users, navigateToEntity } = useAchilles();

  const listQuery = useNotificationsList();
  const unreadQuery = useUnreadNotificationCount();
  const settingsQuery = useNotificationSettings();
  const markOneRead = useMarkNotificationRead();
  const markAllRead = useMarkAllNotificationsRead();
  const updateSettings = useUpdateNotificationSettings();

  const usersById = useMemo(() => {
    const map = new Map<string, ActorView>();
    for (const u of users) {
      map.set(u.id, { name: u.name, avatarUrl: null });
    }
    return map;
  }, [users]);

  const resolveActor = useCallback(
    (id: string) => usersById.get(id) ?? null,
    [usersById]
  );

  const items = useMemo(
    () => flattenNotificationPages(listQuery.data),
    [listQuery.data]
  );
  const unreadCount = unreadQuery.data?.unreadCount ?? 0;

  const refetchVersion =
    listQuery.dataUpdatedAt + unreadQuery.dataUpdatedAt + settingsQuery.dataUpdatedAt;
  const now = usePanelNow(open, refetchVersion);

  const handleOpenItem = useCallback(
    (n: NotificationView) => {
      if (n.isRestricted || !n.target) return;
      if (!n.isRead) {
        markOneRead.mutate(n.id);
      }
      if (openNotificationTarget(n, navigateToEntity)) {
        setOpen(false);
      }
    },
    [markOneRead, navigateToEntity]
  );

  const handleMarkRead = useCallback(
    (n: NotificationView) => {
      if (!n.isRead) {
        markOneRead.mutate(n.id);
      }
    },
    [markOneRead]
  );

  const handleMarkAllRead = useCallback(() => {
    markAllRead.mutate(newestLoadedOccurredAt(items));
  }, [markAllRead, items]);

  const handleChangeDnd = useCallback(
    (next: { isDndEnabled: boolean; dndEndsAt: string | null }) => {
      updateSettings.mutate(next);
    },
    [updateSettings]
  );

  const handleRetry = useCallback(() => {
    void listQuery.refetch();
    void unreadQuery.refetch();
    void settingsQuery.refetch();
  }, [listQuery, unreadQuery, settingsQuery]);

  const handleLoadMore = useCallback(() => {
    if (listQuery.hasNextPage && !listQuery.isFetchingNextPage) {
      void listQuery.fetchNextPage();
    }
  }, [listQuery]);

  return (
    <NotificationCenter
      open={open}
      onOpenChange={setOpen}
      items={items}
      unreadCount={unreadCount}
      isLoading={listQuery.isLoading}
      isError={listQuery.isError}
      onRetry={handleRetry}
      hasMore={Boolean(listQuery.hasNextPage)}
      isLoadingMore={listQuery.isFetchingNextPage}
      onLoadMore={handleLoadMore}
      resolveActor={resolveActor}
      onOpenItem={handleOpenItem}
      onMarkAllRead={handleMarkAllRead}
      onMarkRead={handleMarkRead}
      settings={settingsQuery.data ?? null}
      onChangeDnd={handleChangeDnd}
      now={now}
    />
  );
};
