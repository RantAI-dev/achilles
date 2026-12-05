import { useCallback } from 'react';
import { useMarkNotificationRead } from '../../api/queries/useNotifications';
import { openNotificationTarget } from '../../lib/notifications/targetNav';
import { useAchilles } from '../../store/AchillesContext';
import type { NotificationView } from '../notifications/types';

/**
 * Opens a notification's target and marks it read on the way. Restricted or targetless items do
 * nothing. Returns whether the target was opened.
 */
export function useOpenNotification(): (
  n: Pick<NotificationView, 'id' | 'isRead' | 'isRestricted' | 'target' | 'kind'>
) => boolean {
  const { navigateToEntity } = useAchilles();
  const markRead = useMarkNotificationRead();
  return useCallback(
    (n) => {
      if (n.isRestricted || !n.target) return false;
      if (!n.isRead) {
        markRead.mutate(n.id);
      }
      return openNotificationTarget(n, navigateToEntity);
    },
    [markRead, navigateToEntity]
  );
}
