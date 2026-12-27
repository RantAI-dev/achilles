import { describe, expect, it, mock } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NotificationItem } from '../NotificationItem';
import type { NotificationView } from '../types';

function makeNotification(overrides: Partial<NotificationView> = {}): NotificationView {
  return {
    id: 'n-1',
    recipientId: 'u-1',
    kind: 'chat_mention',
    source: 'chat',
    actorId: 'a-1',
    target: { type: 'channel', id: 'ch-1', parentId: null },
    preview: 'Can you review this PR?',
    count: 1,
    isRead: false,
    readAt: null,
    isSilent: false,
    isRestricted: false,
    occurredAt: new Date(2026, 11, 4, 11, 55, 0).toISOString(),
    createdAt: new Date(2026, 11, 4, 11, 55, 0).toISOString(),
    ...overrides,
  };
}

describe('NotificationItem', () => {
  const now = new Date(2026, 11, 4, 12, 0, 0);

  it('calls onOpen when clicked or when Enter is pressed on a normal row', async () => {
    const user = userEvent.setup();
    const onOpen = mock(() => {});
    const notification = makeNotification();

    render(
      <NotificationItem
        notification={notification}
        actor={{ name: 'Alice Chen', avatarUrl: null }}
        onOpen={onOpen}
        now={now}
      />
    );

    const row = screen.getByRole('button', { name: /Alice Chen mentioned you/ });
    expect(screen.getByText('Can you review this PR?')).toBeTruthy();
    expect(screen.getByText('5m')).toBeTruthy();

    await user.click(row);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen.mock.calls[0]).toEqual([notification]);

    row.focus();
    await user.keyboard('{Enter}');
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('marks restricted items aria-disabled and does not call onOpen on click or Enter', async () => {
    const user = userEvent.setup();
    const onOpen = mock(() => {});
    const restricted = makeNotification({
      isRestricted: true,
      preview: 'Confidential text',
    });

    render(
      <NotificationItem
        notification={restricted}
        actor={{ name: 'Alice Chen', avatarUrl: null }}
        onOpen={onOpen}
        now={now}
      />
    );

    const row = screen.getByRole('button', {
      name: /You no longer have access to this item/,
    });
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expectAbsent(screen.queryByText('Confidential text'));

    await user.click(row);
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('calls onMarkRead with the row when the mark-as-read button is clicked', async () => {
    const user = userEvent.setup();
    const onOpen = mock(() => {});
    const onMarkRead = mock(() => {});
    const notification = makeNotification();

    render(
      <NotificationItem
        notification={notification}
        actor={{ name: 'Alice Chen', avatarUrl: null }}
        onOpen={onOpen}
        onMarkRead={onMarkRead}
        now={now}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Mark as read' }));
    expect(onMarkRead).toHaveBeenCalledTimes(1);
    expect(onMarkRead.mock.calls[0]).toEqual([notification]);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('omits the mark-as-read button on read rows', () => {
    const onOpen = mock(() => {});
    const onMarkRead = mock(() => {});

    render(
      <NotificationItem
        notification={makeNotification({ isRead: true, readAt: new Date(now).toISOString() })}
        actor={{ name: 'Alice Chen', avatarUrl: null }}
        onOpen={onOpen}
        onMarkRead={onMarkRead}
        now={now}
      />
    );

    expectAbsent(screen.queryByRole('button', { name: 'Mark as read' }));
  });

  it('keeps the mark-as-read button on a restricted unread row', async () => {
    const user = userEvent.setup();
    const onOpen = mock(() => {});
    const onMarkRead = mock(() => {});
    const restricted = makeNotification({ isRestricted: true });

    render(
      <NotificationItem
        notification={restricted}
        actor={{ name: 'Alice Chen', avatarUrl: null }}
        onOpen={onOpen}
        onMarkRead={onMarkRead}
        now={now}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Mark as read' }));
    expect(onMarkRead).toHaveBeenCalledTimes(1);
    expect(onMarkRead.mock.calls[0]).toEqual([restricted]);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('shows the first two words initials for a three-word actor name', () => {
    render(
      <NotificationItem
        notification={makeNotification()}
        actor={{ name: 'Samuel Robert Sidabalok', avatarUrl: null }}
        onOpen={() => {}}
        now={now}
      />
    );
    expect(screen.getByText('SR')).toBeTruthy();
  });

  it('exposes the unread state in the accessible name and drops it once read', () => {
    const onOpen = mock(() => {});

    const { rerender } = render(
      <NotificationItem
        notification={makeNotification()}
        actor={{ name: 'Alice Chen', avatarUrl: null }}
        onOpen={onOpen}
        now={now}
      />
    );
    expect(screen.getByRole('button', { name: /Unread/ })).toBeTruthy();

    rerender(
      <NotificationItem
        notification={makeNotification({ isRead: true, readAt: new Date(now).toISOString() })}
        actor={{ name: 'Alice Chen', avatarUrl: null }}
        onOpen={onOpen}
        now={now}
      />
    );
    expectAbsent(screen.queryByRole('button', { name: /Unread/ }));
  });

  it('renders clear text and a kind icon badge for work notifications', () => {
    const { container } = render(
      <NotificationItem
        notification={makeNotification({
          kind: 'work_assigned',
          source: 'work',
          target: { type: 'work_item', id: 'w-1', parentId: null },
          preview: 'WRK-9 Ship onboarding',
        })}
        actor={{ name: 'Alice Chen', avatarUrl: null }}
        onOpen={() => {}}
        now={now}
      />
    );
    expect(screen.getByRole('button', { name: /Alice Chen assigned you a work item/ })).toBeTruthy();
    expect(screen.getByText('WRK-9 Ship onboarding')).toBeTruthy();
    expect(container.querySelector('[data-notification-icon="work_assigned"]')).toBeTruthy();
  });
});
