import type { ActorView, NotificationView } from '../../components/notifications/types';
import { describeNotification } from './describe';
import { actorDisplayName, isChatNotification, notificationStackKey } from './notificationKeys';

export interface DesktopNotifyOptions {
  NotificationCtor: typeof Notification;
}

/**
 * Show an OS notification for an incoming alert while the tab is hidden. The tag is the stack
 * key, so a newer alert for the same conversation replaces the older one instead of stacking.
 * Returns null when the browser refuses to construct the notification, so the caller can fall
 * back to the in-app toast.
 */
export function showDesktopNotification(
  n: NotificationView,
  actor: ActorView | null,
  onOpen: () => void,
  opts: DesktopNotifyOptions
): Notification | null {
  const isChat = isChatNotification(n);
  const { title, body } = describeNotification(n, actor);
  const snippet = body ? body.replace(/\s+/g, ' ').trim() : '';
  const count = isChat ? n.count : 1;
  const text =
    count > 1
      ? `${count} new messages${snippet ? ` · ${snippet}` : ''}`
      : snippet;

  // renotify is missing from this TypeScript DOM lib but supported by browsers.
  const options: NotificationOptions & { renotify?: boolean } = {
    body: text || undefined,
    icon: actor?.avatarUrl ?? undefined,
    tag: notificationStackKey(n),
    silent: false,
    // Chat alerts for a conversation replace each other under one tag; renotify makes each
    // new message buzz again instead of replacing silently.
    renotify: isChatNotification(n),
  };
  let notification: Notification;
  try {
    notification = new opts.NotificationCtor(isChat ? actorDisplayName(actor) : title, options);
  } catch {
    // The constructor can throw even when permission is granted; the caller shows the toast instead.
    return null;
  }

  notification.onclick = () => {
    if (typeof window !== 'undefined' && typeof window.focus === 'function') {
      window.focus();
    }
    onOpen();
    notification.close();
  };

  return notification;
}
