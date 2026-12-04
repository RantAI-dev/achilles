import { beforeEach, describe, expect, it, mock } from 'bun:test';
import type { NotificationView } from '../../../components/notifications/types';
import { showNotificationToast } from '../notificationToast';

const toastMock = mock(() => 'toast-id');

function makeNotification(overrides: Partial<NotificationView> = {}): NotificationView {
  return {
    id: 'notif-42',
    recipientId: 'user-1',
    kind: 'chat_mention',
    source: 'chat',
    actorId: 'actor-1',
    target: { type: 'channel', id: 'ch-1', parentId: null },
    preview: 'Please review the proposal',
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

describe('showNotificationToast', () => {
  beforeEach(() => {
    toastMock.mockClear();
  });

  it('does not call the toast for a silent notification', () => {
    showNotificationToast(
      makeNotification({ isSilent: true }),
      { name: 'Alice', avatarUrl: null },
      () => {},
      toastMock
    );
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('does not call the toast for a restricted notification', () => {
    showNotificationToast(
      makeNotification({ isRestricted: true }),
      { name: 'Alice', avatarUrl: null },
      () => {},
      toastMock
    );
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('calls the toast keyed by notification id with Open action', () => {
    const onOpen = mock(() => {});
    showNotificationToast(
      makeNotification({ id: 'notif-99', preview: 'Ready to ship' }),
      { name: 'Bob', avatarUrl: null },
      onOpen,
      toastMock
    );

    expect(toastMock).toHaveBeenCalledTimes(1);
    const [title, options] = toastMock.mock.calls[0] as unknown as [
      string,
      { id: string; description?: string; action: { label: string; onClick: () => void } },
    ];
    expect(title).toBe('Bob mentioned you');
    expect(options.id).toBe('notif-99');
    expect(options.description).toBe('Ready to ship');
    expect(options.action.label).toBe('Open');
    options.action.onClick();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
