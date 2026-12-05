import type { NotificationResponse } from '../../api/clients/notifications';

export type NotificationWsFrame =
  | { kind: 'ready' }
  | { kind: 'notification.created'; notification: NotificationResponse; unreadCount: number }
  | { kind: 'notification.updated'; notification: NotificationResponse; unreadCount: number }
  | { kind: 'notification.restricted'; unreadCount: number }
  | {
      kind: 'notification.read';
      ids: string[] | null;
      upToOccurredAt: string | null;
      unreadCount: number;
    };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isNotificationPayload(value: unknown): value is NotificationResponse {
  const rec = asRecord(value);
  return (
    rec !== null &&
    typeof rec.id === 'string' &&
    typeof rec.recipientId === 'string' &&
    typeof rec.kind === 'string' &&
    typeof rec.source === 'string' &&
    typeof rec.occurredAt === 'string' &&
    typeof rec.isRead === 'boolean' &&
    typeof rec.isSilent === 'boolean' &&
    typeof rec.isRestricted === 'boolean'
  );
}

/** Parses an incoming WebSocket frame into a typed notification event, or `null` if unrelated. */
export function parseNotificationWsFrame(frame: unknown): NotificationWsFrame | null {
  const obj = asRecord(frame);
  if (!obj || typeof obj.type !== 'string') return null;

  if (obj.type === 'ready') {
    return { kind: 'ready' };
  }
  if (obj.type !== 'event') return null;

  const event = asRecord(obj.event);
  if (!event || typeof event.type !== 'string') return null;
  const data = asRecord(event.data);
  if (!data) return null;

  switch (event.type) {
    case 'notification.created':
    case 'notification.updated': {
      const notification = data.notification;
      const unreadCount = data.unreadCount;
      if (!isNotificationPayload(notification) || typeof unreadCount !== 'number') {
        return null;
      }
      return {
        kind: event.type,
        notification,
        unreadCount,
      };
    }
    case 'notification.restricted': {
      const unreadCount = data.unreadCount;
      if (typeof unreadCount !== 'number') return null;
      return { kind: 'notification.restricted', unreadCount };
    }
    case 'notification.read': {
      const unreadCount = data.unreadCount;
      if (typeof unreadCount !== 'number') return null;

      let ids: string[] | null = null;
      if (data.ids !== null && data.ids !== undefined) {
        if (!Array.isArray(data.ids) || data.ids.some((id) => typeof id !== 'string')) {
          return null;
        }
        ids = data.ids;
      }

      const upToOccurredAt =
        data.upToOccurredAt === null || data.upToOccurredAt === undefined
          ? null
          : typeof data.upToOccurredAt === 'string'
            ? data.upToOccurredAt
            : null;
      if (
        data.upToOccurredAt !== null &&
        data.upToOccurredAt !== undefined &&
        upToOccurredAt === null
      ) {
        return null;
      }

      return {
        kind: 'notification.read',
        ids,
        upToOccurredAt,
        unreadCount,
      };
    }
    default:
      return null;
  }
}
