import type { toast } from 'sonner';
import type { ActorView, NotificationView } from '../../components/notifications/types';
import { showDesktopNotification } from './desktopNotify';
import { showNotificationToast } from './notificationToast';

export interface IncomingNotifyOptions {
  resolveConversationLabel?: (conversationId: string) => string | null;
  /** Defaults to `document.visibilityState === 'visible'`; tests inject a getter. */
  isVisible?: () => boolean;
  /** Defaults to the global `Notification`; tests inject a fake. Null disables OS alerts. */
  NotificationCtor?: typeof Notification | null;
  /** Passed through to the in-app toast; tests inject a spy. */
  notify?: typeof toast;
}

/**
 * Show a live alert for one incoming notification. A hidden tab with granted permission gets
 * the OS notification instead of the toast, never both for the same event. If the browser
 * refuses to construct that OS notification, the in-app toast is shown instead. The stacked
 * message count is the server's `count`, so this module keeps no state between alerts.
 */
export function notifyIncoming(
  n: NotificationView,
  actor: ActorView | null,
  onOpen: () => void,
  opts: IncomingNotifyOptions = {}
): void {
  if (n.isSilent || n.isRestricted) {
    return;
  }

  const isVisible = opts.isVisible
    ? opts.isVisible()
    : typeof document === 'undefined' || document.visibilityState === 'visible';
  if (!isVisible) {
    const Ctor =
      opts.NotificationCtor !== undefined
        ? opts.NotificationCtor
        : typeof Notification === 'undefined'
          ? null
          : Notification;
    if (Ctor && Ctor.permission === 'granted') {
      const shown = showDesktopNotification(n, actor, onOpen, { NotificationCtor: Ctor });
      if (shown) return;
    }
  }

  showNotificationToast(n, actor, onOpen, {
    notify: opts.notify,
    resolveConversationLabel: opts.resolveConversationLabel,
  });
}
