import type { ActorView, NotificationView } from '../../components/notifications/types';
import { describeNotification } from './describe';
import { actorDisplayName, isChatNotification, notificationStackKey } from './notificationKeys';

export interface DesktopNotifyOptions {
  NotificationCtor: typeof Notification;
}

/**
 * Show an OS notification for an incoming alert while the tab is hidden. The tag is
 * `{recipientId}:{stackKey}`, so a later alert for the same stack replaces the older one and one
 * user's alert never replaces another user's. Returns null when the browser refuses to construct
 * the notification, so the caller can fall back to the in-app toast.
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

  // Thread replies, quote replies, and reactions describe themselves; the remaining chat kinds
  // keep the conversation-message alert with the sender's name as the title.
  let osTitle: string;
  let text: string;
  if (n.kind === 'chat_thread_reply') {
    osTitle = actorDisplayName(actor);
    text =
      n.count > 1 ? `${n.count} new replies${snippet ? ` · ${snippet}` : ''}` : snippet;
  } else if (n.kind === 'chat_reaction' || n.kind === 'chat_quote_reply') {
    // A quote reply's alert is titled "{name} replied to your message", body the preview.
    osTitle = title;
    text = snippet;
  } else {
    const count = isChat ? n.count : 1;
    osTitle = isChat ? actorDisplayName(actor) : title;
    text = count > 1 ? `${count} new messages${snippet ? ` · ${snippet}` : ''}` : snippet;
  }

  // renotify is missing from this TypeScript DOM lib but supported by browsers.
  const options: NotificationOptions & { renotify?: boolean } = {
    body: text || undefined,
    icon: actor?.avatarUrl ?? undefined,
    tag: `${n.recipientId}:${notificationStackKey(n)}`,
    silent: false,
    // Chat alerts for a stack replace each other under one tag; renotify makes each new
    // message buzz again instead of replacing silently.
    renotify: isChatNotification(n),
  };
  let notification: Notification;
  try {
    notification = new opts.NotificationCtor(osTitle, options);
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
