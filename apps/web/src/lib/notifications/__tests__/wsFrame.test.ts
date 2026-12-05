import { describe, expect, it } from 'bun:test';
import type { NotificationView } from '../../../components/notifications/types';
import { parseNotificationWsFrame } from '../wsFrame';

function makeNotification(overrides: Partial<NotificationView> = {}): NotificationView {
  return {
    id: 'n-1',
    recipientId: 'u-1',
    kind: 'chat_dm',
    source: 'chat',
    actorId: 'a-1',
    target: { type: 'conversation', id: 'conv-1', parentId: null },
    preview: 'Hello there',
    count: 1,
    isRead: false,
    readAt: null,
    isSilent: false,
    isRestricted: false,
    occurredAt: new Date(2026, 11, 4, 23, 50, 0).toISOString(),
    createdAt: new Date(2026, 11, 4, 23, 50, 0).toISOString(),
    ...overrides,
  };
}

describe('parseNotificationWsFrame', () => {
  it('parses notification.created, notification.updated, notification.read, and ready', () => {
    const n = makeNotification();
    expect(parseNotificationWsFrame({ type: 'ready' })).toEqual({ kind: 'ready' });
    expect(
      parseNotificationWsFrame({
        type: 'event',
        event: {
          id: 'e-1',
          type: 'notification.created',
          occurredAt: n.occurredAt,
          tenantId: 'org-1',
          data: { notification: n, unreadCount: 3 },
        },
      })
    ).toEqual({ kind: 'notification.created', notification: n, unreadCount: 3 });

    expect(
      parseNotificationWsFrame({
        type: 'event',
        event: {
          id: 'e-2',
          type: 'notification.read',
          occurredAt: n.occurredAt,
          tenantId: 'org-1',
          data: { ids: null, upToOccurredAt: n.occurredAt, unreadCount: 0 },
        },
      })
    ).toEqual({
      kind: 'notification.read',
      ids: null,
      upToOccurredAt: n.occurredAt,
      unreadCount: 0,
    });
  });

  it('parses notification.restricted and rejects one without a count', () => {
    expect(
      parseNotificationWsFrame({
        type: 'event',
        event: {
          id: 'e-3',
          type: 'notification.restricted',
          occurredAt: '2026-12-04T09:10:00.000Z',
          tenantId: 'org-1',
          data: { unreadCount: 2 },
        },
      })
    ).toEqual({ kind: 'notification.restricted', unreadCount: 2 });

    expect(
      parseNotificationWsFrame({
        type: 'event',
        event: { id: 'e-4', type: 'notification.restricted', occurredAt: '', tenantId: 'o', data: {} },
      })
    ).toBeNull();
  });
});
