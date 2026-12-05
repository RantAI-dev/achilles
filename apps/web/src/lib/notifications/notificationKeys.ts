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
 * Key shared by the in-app toast and the OS notification for one alert. A thread reply keys by
 * its root (`thread:{rootId}`), a reaction by its own row (one per reactor, never replaced), and
 * the other chat kinds by conversation, so one alert per conversation — a buzz or mention
 * replaces the message toast on purpose. Other kinds key by notification id.
 */
export function notificationStackKey(n: NotificationView): string {
  if (n.kind === 'chat_thread_reply') {
    return n.target?.type === 'message' ? `thread:${n.target.id}` : n.id;
  }
  if (n.kind === 'chat_reaction') return n.id;
  return isChatNotification(n) ? (targetConversationId(n) ?? n.id) : n.id;
}
