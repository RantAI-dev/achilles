import type { ActorView, NotificationView } from '../../components/notifications/types';
import { targetConversationId } from './targetNav';

/** Sender name for an alert; "Someone" when the actor is unknown or has a blank name. */
export function actorDisplayName(actor: ActorView | null): string {
  return actor?.name?.trim() || 'Someone';
}

export function isChatNotification(n: NotificationView): boolean {
  return n.kind.startsWith('chat_');
}

/**
 * Key shared by the in-app toast and the OS notification for one alert. Every chat kind keys by
 * conversation, so one toast per conversation. A buzz or mention replaces the message toast on
 * purpose. Other kinds key by notification id.
 */
export function notificationStackKey(n: NotificationView): string {
  return isChatNotification(n) ? (targetConversationId(n) ?? n.id) : n.id;
}
