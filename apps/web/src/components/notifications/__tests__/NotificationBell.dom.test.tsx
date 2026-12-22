import { describe, expect, it, mock } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NotificationBell } from '../NotificationBell';

describe('NotificationBell', () => {
  it('sets aria-label to "Notifications" and omits badge when unreadCount is 0', () => {
    render(<NotificationBell unreadCount={0} isDndActive={false} />);

    const button = screen.getByRole('button', { name: 'Notifications' });
    expect(button.getAttribute('aria-label')).toBe('Notifications');
    expect(button.textContent).toBe('');
  });

  it('includes unread count in aria-label and renders count up to 99', () => {
    const { rerender } = render(<NotificationBell unreadCount={7} isDndActive={false} />);

    const button = screen.getByRole('button', { name: 'Notifications, 7 unread' });
    expect(button.getAttribute('aria-label')).toBe('Notifications, 7 unread');
    expectAbsent(screen.queryByText('99+'));

    rerender(<NotificationBell unreadCount={99} isDndActive={false} />);
    expect(screen.getByRole('button', { name: 'Notifications, 99 unread' })).toBeTruthy();
    expectAbsent(screen.queryByText('99+'));
  });

  it('shows static "99+" when unreadCount is above 99', () => {
    render(<NotificationBell unreadCount={120} isDndActive={false} />);

    const button = screen.getByRole('button', { name: 'Notifications, 120 unread' });
    expect(button.getAttribute('aria-label')).toBe('Notifications, 120 unread');
    expect(screen.getByText('99+')).toBeTruthy();
  });

  it('keeps the unread count visible and labelled when DND is active and invokes onClick', async () => {
    const user = userEvent.setup();
    const onClick = mock(() => {});

    render(<NotificationBell unreadCount={105} isDndActive onClick={onClick} />);

    const button = screen.getByRole('button', { name: 'Notifications, 105 unread' });
    expect(button.getAttribute('aria-label')).toBe('Notifications, 105 unread');
    expect(screen.getByText('99+')).toBeTruthy();

    await user.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
