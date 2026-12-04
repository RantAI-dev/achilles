import type { ActorView, NotificationView } from '../../components/notifications/types';
import { describeNotification } from './describe';
import { targetConversationId } from './targetNav';

export interface DesktopNotifyOptions {
  NotificationCtor: typeof Notification;
  /** Messages arrived since this conversation's alert started; folded into the body once > 1. */
  chatCount?: number;
  /** Runs when the notification closes, so per-conversation counts can reset. */
  onStackEnd?: () => void;
}

/**
 * Show an OS notification for an incoming alert while the tab is hidden. `tag` is the
 * conversation id, so a newer message replaces the older notification instead of stacking.
 */
export function showDesktopNotification(
  n: NotificationView,
  actor: ActorView | null,
  onOpen: () => void,
  opts: DesktopNotifyOptions
): Notification {
  const isChat = n.kind.startsWith('chat_');
  const { title, body } = describeNotification(n, actor);
  const name = actor?.name?.trim() || 'Someone';
  const snippet = body ? body.replace(/\s+/g, ' ').trim() : '';
  const count = opts.chatCount ?? 1;
  const text =
    count > 1
      ? `${count} new messages${snippet ? ` · ${snippet}` : ''}`
      : snippet;

  const notification = new opts.NotificationCtor(isChat ? name : title, {
    body: text || undefined,
    icon: actor?.avatarUrl ?? undefined,
    tag: targetConversationId(n) ?? n.id,
    silent: false,
  });

  notification.onclick = () => {
    if (typeof window !== 'undefined' && typeof window.focus === 'function') {
      window.focus();
    }
    onOpen();
    notification.close();
  };
  notification.onclose = () => opts.onStackEnd?.();

  return notification;
}
