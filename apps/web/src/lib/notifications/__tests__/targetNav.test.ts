import { describe, expect, it, mock } from 'bun:test';
import type { NotificationView } from '../../../components/notifications/types';
import { chatNav } from '../../../modules/chat/state/chatNav';
import { openNotificationTarget, shouldToastNotification } from '../targetNav';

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

describe('shouldToastNotification', () => {
  it('suppresses silent, restricted, and active-conversation notifications', () => {
    const dm = makeNotification({ target: { type: 'conversation', id: 'conv-1', parentId: null } });
    const mention = makeNotification({
      kind: 'chat_mention',
      target: { type: 'message', id: 'msg-1', parentId: 'conv-1' },
    });

    expect(shouldToastNotification(dm, null)).toBe(true);
    expect(shouldToastNotification(dm, 'conv-2')).toBe(true);
    expect(shouldToastNotification(dm, 'conv-1')).toBe(false);
    expect(shouldToastNotification(mention, 'conv-1')).toBe(false);
    expect(shouldToastNotification(mention, 'conv-2')).toBe(true);
    expect(shouldToastNotification({ ...dm, isSilent: true }, null)).toBe(false);
    expect(shouldToastNotification({ ...dm, isRestricted: true }, null)).toBe(false);
  });
});

describe('openNotificationTarget', () => {
  it('opens conversation/message targets in chat and opens nothing when restricted', () => {
    const navigate = mock(() => {});

    expect(
      openNotificationTarget(
        makeNotification({ target: { type: 'conversation', id: 'conv-9', parentId: null } }),
        navigate
      )
    ).toBe(true);
    expect(navigate).toHaveBeenCalledWith('chat', 'conv-9');

    navigate.mockClear();
    expect(
      openNotificationTarget(
        makeNotification({ target: { type: 'message', id: 'msg-1', parentId: 'conv-7' } }),
        navigate
      )
    ).toBe(true);
    expect(navigate).toHaveBeenCalledWith('chat', 'conv-7');

    navigate.mockClear();
    expect(
      openNotificationTarget(makeNotification({ isRestricted: true, target: null }), navigate)
    ).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('opens the conversation of a missed call', () => {
    const navigate = mock(() => {});
    expect(
      openNotificationTarget(
        makeNotification({
          kind: 'call_missed',
          source: 'calls',
          target: { type: 'conversation', id: 'conv-dm-jordan', parentId: null },
        }),
        navigate
      )
    ).toBe(true);
    expect(navigate).toHaveBeenCalledWith('chat', 'conv-dm-jordan');
  });

  it('opens a thread reply with its thread open, and a reaction as the conversation alone', () => {
    const navigate = mock(() => {});
    chatNav.setOpenThread(null);

    expect(
      openNotificationTarget(
        makeNotification({
          kind: 'chat_thread_reply',
          target: { type: 'message', id: 'root-1', parentId: 'conv-7' },
        }),
        navigate
      )
    ).toBe(true);
    expect(navigate).toHaveBeenCalledWith('chat', 'conv-7');
    expect(chatNav.getSnapshot().openThreadRootId).toBe('root-1');

    navigate.mockClear();
    expect(
      openNotificationTarget(
        makeNotification({
          kind: 'chat_reaction',
          target: { type: 'message', id: 'msg-1', parentId: 'conv-7' },
        }),
        navigate
      )
    ).toBe(true);
    expect(navigate).toHaveBeenCalledWith('chat', 'conv-7');

    chatNav.setOpenThread(null);
  });
});
