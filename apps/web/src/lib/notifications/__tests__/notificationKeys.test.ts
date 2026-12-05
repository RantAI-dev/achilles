import { describe, expect, it } from 'bun:test';
import type { NotificationView } from '../../../components/notifications/types';
import { notificationStackKey } from '../notificationKeys';

function makeNotification(overrides: Partial<NotificationView> = {}): NotificationView {
  return {
    id: 'n-1',
    recipientId: 'u-1',
    kind: 'chat_dm',
    source: 'chat',
    actorId: 'a-1',
    target: { type: 'conversation', id: 'conv-1', parentId: null },
    preview: 'Hello',
    count: 1,
    isRead: false,
    readAt: null,
    isSilent: false,
    isRestricted: false,
    occurredAt: '2026-12-04T08:30:00.000Z',
    createdAt: '2026-12-04T08:30:00.000Z',
    ...overrides,
  };
}

describe('notificationStackKey', () => {
  it('keys a thread reply by its root, not by the conversation', () => {
    expect(
      notificationStackKey(
        makeNotification({
          kind: 'chat_thread_reply',
          target: { type: 'message', id: 'root-9', parentId: 'conv-1' },
        })
      )
    ).toBe('thread:root-9');
  });

  it('keys a reaction by the notification id, so each reactor keeps its own stack', () => {
    expect(
      notificationStackKey(
        makeNotification({
          id: 'reaction-row-1',
          kind: 'chat_reaction',
          target: { type: 'message', id: 'msg-1', parentId: 'conv-1' },
        })
      )
    ).toBe('reaction-row-1');
  });

  it('keys the other chat kinds by conversation and the rest by notification id', () => {
    expect(notificationStackKey(makeNotification({ kind: 'chat_dm' }))).toBe('conv-1');
    expect(
      notificationStackKey(
        makeNotification({ kind: 'chat_mention', target: { type: 'message', id: 'm', parentId: 'c' } })
      )
    ).toBe('c');
    expect(
      notificationStackKey(makeNotification({ kind: 'task_assigned', target: null }))
    ).toBe('n-1');
  });
});
