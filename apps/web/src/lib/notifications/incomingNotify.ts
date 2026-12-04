import type { toast } from 'sonner';
import type { ActorView, NotificationView } from '../../components/notifications/types';
import { showDesktopNotification } from './desktopNotify';
import { isDesktopNotifyEnabled } from './desktopOptIn';
import { showNotificationToast } from './notificationToast';
import type { OsAlertLeader } from './osAlertLeader';
import type { TabPresence } from './tabPresence';

export interface IncomingNotifyOptions {
  resolveConversationLabel?: (conversationId: string) => string | null;
  /** Defaults to `document.visibilityState === 'visible'`; tests inject a getter. */
  isVisible?: () => boolean;
  /** Defaults to `document.hasFocus()`; tests inject a getter. */
  hasFocus?: () => boolean;
  /** Defaults to the global `Notification`; tests inject a fake. Null disables OS alerts. */
  NotificationCtor?: typeof Notification | null;
  /** Passed through to the in-app toast; tests inject a spy. */
  notify?: typeof toast;
  /** Sibling-tab presence. Without it this tab decides alone. */
  tabs?: Pick<TabPresence, 'siblingFocused'> | null;
  /** Elects one background tab to create OS notifications. Without it every tab may. */
  leader?: Pick<OsAlertLeader, 'role'> | null;
}

/**
 * Show a live alert for one incoming notification, and return the OS notification if one was
 * shown (null for a toast or a silent alert).
 *
 * A hidden tab with a visible, focused sibling shows nothing: the sibling already shows the
 * alert. Otherwise the OS notification needs all of: this tab is not the one the user is looking
 * at (hidden or unfocused), the browser permission is granted, the recipient opted in, and this
 * tab is the elected leader. A background tab that another tab is known to lead shows nothing,
 * because that tab alerts. Anything else, including a lock request still in flight, shows the
 * in-app toast, so no message ends without an alert. If the browser refuses to construct the OS
 * notification, the toast is shown instead. The stacked message count is the
 * server's `count`, so this module keeps no state between alerts.
 */
export function notifyIncoming(
  n: NotificationView,
  actor: ActorView | null,
  onOpen: () => void,
  opts: IncomingNotifyOptions = {}
): Notification | null {
  if (n.isSilent || n.isRestricted) {
    return null;
  }

  const isVisible = opts.isVisible
    ? opts.isVisible()
    : typeof document === 'undefined' || document.visibilityState === 'visible';
  const hasFocus = opts.hasFocus
    ? opts.hasFocus()
    : typeof document !== 'undefined' && document.hasFocus();
  const userIsHere = isVisible && hasFocus;
  const siblingHasFocus = opts.tabs?.siblingFocused(n.recipientId) ?? false;

  if (!userIsHere && siblingHasFocus) {
    return null;
  }

  const Ctor =
    opts.NotificationCtor !== undefined
      ? opts.NotificationCtor
      : typeof Notification === 'undefined'
        ? null
        : Notification;
  const osPathOpen =
    !userIsHere &&
    Ctor !== null &&
    Ctor.permission === 'granted' &&
    isDesktopNotifyEnabled(n.recipientId);

  if (osPathOpen) {
    const role = opts.leader?.role(n.recipientId) ?? 'leader';
    if (role === 'other') {
      // Another tab is known to hold the OS alert for this user; a toast here would only appear
      // on return.
      return null;
    }
    if (role === 'leader') {
      const shown = showDesktopNotification(n, actor, onOpen, { NotificationCtor: Ctor });
      if (shown) return shown;
    }
    // `pending`: this tab's answer is not known yet, so the toast is the alert for now.
  }

  showNotificationToast(n, actor, onOpen, {
    notify: opts.notify,
    resolveConversationLabel: opts.resolveConversationLabel,
  });
  return null;
}
