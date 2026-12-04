import { toast } from 'sonner';
import type { ActorView, NotificationView } from '../../components/notifications/types';
import { describeNotification } from './describe';

/**
 * Show a sonner toast for a non-silent, non-restricted notification, keyed by
 * notification id so updates replace rather than stack.
 */
export function showNotificationToast(
  n: NotificationView,
  actor: ActorView | null,
  onOpen: () => void
): void {
  if (n.isSilent || n.isRestricted) {
    return;
  }

  const { title, body } = describeNotification(n, actor);
  toast(title, {
    id: n.id,
    description: body ?? undefined,
    action: {
      label: 'Open',
      onClick: onOpen,
    },
  });
}
