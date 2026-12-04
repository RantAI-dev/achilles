import type { toast } from 'sonner';
import type { ActorView, NotificationView } from '../../components/notifications/types';
import { showDesktopNotification } from './desktopNotify';
import { showNotificationToast } from './notificationToast';
import { targetConversationId } from './targetNav';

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
 * One live alert per conversation: chat alerts are keyed by conversation id, and the
 * per-conversation count resets when its toast or OS notification is dismissed, clicked,
 * or auto-closed. A hidden tab with granted permission gets the OS notification instead of
 * the toast — never both for the same event.
 */
const chatStackCounts = new Map<string, number>();

export function resetIncomingNotifyCounts(): void {
  chatStackCounts.clear();
}

export function notifyIncoming(
  n: NotificationView,
  actor: ActorView | null,
  onOpen: () => void,
  opts: IncomingNotifyOptions = {}
): void {
  if (n.isSilent || n.isRestricted) {
    return;
  }

  const isChat = n.kind.startsWith('chat_');
  const stackKey = isChat ? (targetConversationId(n) ?? n.id) : n.id;
  // Only chat alerts count stacked messages; a repeated non-chat id must not grow a counter.
  const count = isChat ? (chatStackCounts.get(stackKey) ?? 0) + 1 : 1;
  if (isChat) {
    chatStackCounts.set(stackKey, count);
  }
  const onStackEnd = isChat
    ? () => {
        chatStackCounts.delete(stackKey);
      }
    : undefined;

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
      showDesktopNotification(n, actor, onOpen, {
        NotificationCtor: Ctor,
        chatCount: count,
        onStackEnd,
      });
      return;
    }
  }

  showNotificationToast(n, actor, onOpen, {
    notify: opts.notify,
    resolveConversationLabel: opts.resolveConversationLabel,
    chatCount: count,
    onStackEnd,
  });
}
