import { afterEach, describe, expect, it, mock } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NotificationPanel, type NotificationPanelProps } from '../NotificationPanel';
import type { NotificationView } from '../types';

class FakeNotification {
  static permission: NotificationPermission = 'default';
  constructor(public title: string, public options: NotificationOptions) {}
  close(): void {}
}

const GLOBAL = globalThis as { Notification?: unknown };
let realNotification: unknown;

afterEach(() => {
  GLOBAL.Notification = realNotification;
  FakeNotification.permission = 'default';
});

function makeNotification(overrides: Partial<NotificationView> = {}): NotificationView {
  const nowIso = new Date(2026, 11, 4, 11, 50, 0).toISOString();
  return {
    id: 'n-1',
    recipientId: 'u-1',
    kind: 'chat_dm',
    source: 'chat',
    actorId: 'a-1',
    target: { type: 'dm', id: 'dm-1', parentId: null },
    preview: 'Lunch at noon?',
    count: 1,
    isRead: false,
    readAt: null,
    isSilent: false,
    isRestricted: false,
    occurredAt: nowIso,
    createdAt: nowIso,
    ...overrides,
  };
}

function makeProps(overrides: Partial<NotificationPanelProps> = {}): NotificationPanelProps {
  return {
    items: [],
    unreadCount: 0,
    isLoading: false,
    isError: false,
    onRetry: () => {},
    hasMore: false,
    isLoadingMore: false,
    onLoadMore: () => {},
    resolveActor: () => ({ name: 'Alice Chen', avatarUrl: null }),
    onOpenItem: () => {},
    onMarkAllRead: () => {},
    settings: { isDndEnabled: false, dndEndsAt: null, isDndActive: false },
    onChangeDnd: () => {},
    now: new Date(2026, 11, 4, 12, 0, 0),
    ...overrides,
  };
}

describe('NotificationPanel', () => {
  it('disables "Mark all read" at 0 unread and calls onMarkAllRead when unread > 0', async () => {
    const user = userEvent.setup();
    const onMarkAllRead = mock(() => {});

    const { rerender } = render(
      <NotificationPanel {...makeProps({ unreadCount: 0, onMarkAllRead })} />
    );

    const markAllButton = screen.getByRole('button', { name: 'Mark all read' }) as HTMLButtonElement;
    expect(markAllButton.disabled).toBe(true);
    await user.click(markAllButton);
    expect(onMarkAllRead).not.toHaveBeenCalled();

    rerender(<NotificationPanel {...makeProps({ unreadCount: 2, onMarkAllRead })} />);
    expect((screen.getByRole('button', { name: 'Mark all read' }) as HTMLButtonElement).disabled).toBe(
      false
    );
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    expect(onMarkAllRead).toHaveBeenCalledTimes(1);
  });

  it('renders loading, error, and empty states', async () => {
    const user = userEvent.setup();
    const onRetry = mock(() => {});

    const { rerender } = render(
      <NotificationPanel {...makeProps({ isLoading: true })} />
    );
    expect(screen.getByRole('status', { name: 'Loading notifications' })).toBeTruthy();

    rerender(<NotificationPanel {...makeProps({ isError: true, onRetry })} />);
    expect(screen.getByText('Notifications did not load.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(<NotificationPanel {...makeProps({ items: [] })} />);
    expect(screen.getByText("You're all caught up.")).toBeTruthy();
    expect(screen.getByText('New mentions and messages appear here.')).toBeTruthy();
  });

  it('passes onMarkRead through to the list rows', async () => {
    const user = userEvent.setup();
    const onMarkRead = mock(() => {});

    render(
      <NotificationPanel
        {...makeProps({ items: [makeNotification()], unreadCount: 1, onMarkRead })}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Mark as read' }));
    expect(onMarkRead).toHaveBeenCalledTimes(1);
    expect(onMarkRead.mock.calls[0][0].id).toBe('n-1');
  });

  it('renders grouped notifications, Load more button, and DND menu choices', async () => {
    const user = userEvent.setup();
    const onLoadMore = mock(() => {});
    const onChangeDnd = mock(() => {});
    const now = new Date(2026, 11, 4, 12, 0, 0);

    render(
      <NotificationPanel
        {...makeProps({
          items: [makeNotification()],
          unreadCount: 1,
          hasMore: true,
          onLoadMore,
          onChangeDnd,
          now,
        })}
      />
    );

    expect(screen.getByText('Today')).toBeTruthy();
    expect(screen.getByText('Alice Chen sent you a message')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(onLoadMore).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: /Do not disturb: off/ }));
    await user.click(screen.getByRole('menuitem', { name: 'For 1 hour' }));
    expect(onChangeDnd).toHaveBeenCalledWith({
      isDndEnabled: true,
      dndEndsAt: new Date(2026, 11, 4, 13, 0, 0).toISOString(),
    });
  });

  it('offers desktop notifications only when a current user is given and permission is unset', () => {
    realNotification = GLOBAL.Notification;
    GLOBAL.Notification = FakeNotification;

    const { unmount } = render(<NotificationPanel {...makeProps({ currentUserId: 'u-1' })} />);
    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();
    unmount();

    render(<NotificationPanel {...makeProps()} />);
    expectAbsent(screen.queryByTestId('desktop-notify-banner'));
  });

  it('offers Enable without a browser prompt when permission was already granted and this user has not opted in', () => {
    realNotification = GLOBAL.Notification;
    GLOBAL.Notification = FakeNotification;
    FakeNotification.permission = 'granted';

    const { unmount } = render(<NotificationPanel {...makeProps({ currentUserId: 'u-1' })} />);
    expect(screen.getByText('Enable desktop notifications')).toBeTruthy();
    unmount();
  });
});
