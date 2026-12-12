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
import { usePanelNow } from '../../lib/notifications/usePanelNow';
import { useAchilles } from '../../store/AchillesContext';
import { NotificationCenter } from '../notifications/NotificationCenter';
import type { NotificationView } from '../notifications/types';
import { useNotificationActors } from './useNotificationActors';
import { useOpenNotification } from './useOpenNotification';

export const TopBarNotificationCenter: React.FC<{
  /** Runs after a notification opened its target, so the phone's drawer can step aside. */
  onOpened?: () => void;
}> = ({ onOpened }) => {
  const [open, setOpen] = useState(false);
  const { currentUser } = useAchilles();
  const resolveActor = useNotificationActors();
  const openNotification = useOpenNotification();

  const listQuery = useNotificationsList();
  const unreadQuery = useUnreadNotificationCount();
  const settingsQuery = useNotificationSettings();
  const markOneRead = useMarkNotificationRead();
  const markAllRead = useMarkAllNotificationsRead();
  const updateSettings = useUpdateNotificationSettings();

  const items = useMemo(
    () => flattenNotificationPages(listQuery.data),
    [listQuery.data]
  );
  const unreadCount = unreadQuery.data?.unreadCount ?? 0;

  // A sum is a safe version: each `dataUpdatedAt` only grows, so any refetch bumps it.
  const refetchVersion =
    listQuery.dataUpdatedAt + unreadQuery.dataUpdatedAt + settingsQuery.dataUpdatedAt;
  const now = usePanelNow(open, refetchVersion);

  const handleOpenItem = useCallback(
    (n: NotificationView) => {
      if (openNotification(n)) {
        setOpen(false);
        onOpened?.();
      }
    },
    [openNotification, onOpened]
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
      currentUserId={currentUser.id}
      now={now}
    />
  );
};
