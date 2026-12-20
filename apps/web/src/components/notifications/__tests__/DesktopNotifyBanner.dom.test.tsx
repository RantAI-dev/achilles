import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DesktopNotifyBanner } from '../DesktopNotifyBanner';
import { isDesktopNotifyEnabled } from '../../../lib/notifications/desktopOptIn';

class FakeNotification {
  static permission: NotificationPermission = 'default';
  static requestPermission = mock(() => {
    FakeNotification.permission = 'granted';
    return Promise.resolve<NotificationPermission>('granted');
  });

  constructor(public title: string, public options: NotificationOptions) {}
  close(): void {}
}

const GLOBAL = globalThis as { Notification?: unknown };
let realNotification: unknown;

beforeEach(() => {
  realNotification = GLOBAL.Notification;
  GLOBAL.Notification = FakeNotification;
  FakeNotification.permission = 'default';
  FakeNotification.requestPermission.mockClear();
  window.localStorage.clear();
});

afterEach(() => {
  GLOBAL.Notification = realNotification;
  window.localStorage.clear();
});

describe('DesktopNotifyBanner', () => {
  it('asks for permission only when Enable is clicked, then opts this user in and hides the prompt', async () => {
    const user = userEvent.setup();
    render(<DesktopNotifyBanner userId="u-1" />);

    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();
    expect(screen.getByText('Enable desktop notifications')).toBeTruthy();
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Enable' }));
    expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expectAbsent(screen.queryByTestId('desktop-notify-banner'));
    });
    expect(isDesktopNotifyEnabled('u-1')).toBe(true);
  });

  it('hides the prompt when the browser refuses the permission, and does not opt the user in', async () => {
    const user = userEvent.setup();
    FakeNotification.requestPermission.mockImplementationOnce(() => {
      FakeNotification.permission = 'denied';
      return Promise.resolve<NotificationPermission>('denied');
    });
    render(<DesktopNotifyBanner userId="u-1" />);

    await user.click(screen.getByRole('button', { name: 'Enable' }));
    await waitFor(() => {
      // Once the browser refuses, the first-time prompt gives way to the setting row.
      expectAbsent(screen.queryByTestId('desktop-notify-banner'));
    });
    expect(isDesktopNotifyEnabled('u-1')).toBe(false);
  });

  it('keeps the prompt when requestPermission throws instead of crashing the panel', async () => {
    const user = userEvent.setup();
    FakeNotification.requestPermission.mockImplementationOnce(() => {
      throw new Error('blocked by the browser');
    });
    render(<DesktopNotifyBanner userId="u-1" />);

    await user.click(screen.getByRole('button', { name: 'Enable' }));
    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();
    expect(isDesktopNotifyEnabled('u-1')).toBe(false);
  });

  it('stores the Not now choice per user and keeps it hidden on remount', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<DesktopNotifyBanner userId="u-1" />);
    await user.click(screen.getByRole('button', { name: 'Not now' }));

    expectAbsent(screen.queryByTestId('desktop-notify-banner'));
    expect(window.localStorage.getItem('achilles.desktopNotify.declined.u-1')).toBe('1');

    unmount();
    const again = render(<DesktopNotifyBanner userId="u-1" />);
    expectAbsent(screen.queryByTestId('desktop-notify-banner'));
    again.unmount();

    // A different user has not declined, so they still see the prompt.
    render(<DesktopNotifyBanner userId="u-2" />);
    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();
  });

  it('shows nothing once permission is denied', () => {
    FakeNotification.permission = 'denied';
    const { unmount } = render(<DesktopNotifyBanner userId="u-1" />);
    expectAbsent(screen.queryByTestId('desktop-notify-banner'));
    expectAbsent(screen.queryByTestId('desktop-notify-on'));
    unmount();
  });

  it('shows nothing when the Notification API is missing', () => {
    GLOBAL.Notification = undefined;
    const { unmount } = render(<DesktopNotifyBanner userId="u-1" />);
    expectAbsent(screen.queryByTestId('desktop-notify-banner'));
    expectAbsent(screen.queryByTestId('desktop-notify-on'));
    unmount();
  });

  it('with permission granted but no opt-in, offers Enable and only opts in without prompting', async () => {
    const user = userEvent.setup();
    FakeNotification.permission = 'granted';
    render(<DesktopNotifyBanner userId="u-1" />);

    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Enable' }));

    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
    expect(isDesktopNotifyEnabled('u-1')).toBe(true);
    await waitFor(() => {
      expectAbsent(screen.queryByTestId('desktop-notify-banner'));
    });
  });

  it('hides the prompt for a user who already opted in', () => {
    FakeNotification.permission = 'granted';
    window.localStorage.setItem('achilles.desktopNotify.enabled.u-1', '1');
    render(<DesktopNotifyBanner userId="u-1" />);
    expectAbsent(screen.queryByTestId('desktop-notify-banner'));
  });

  it('user A opts in on the shared browser, user B signs in and sees the prompt', () => {
    FakeNotification.permission = 'granted';
    window.localStorage.setItem('achilles.desktopNotify.enabled.user-a', '1');
    const userA = render(<DesktopNotifyBanner userId="user-a" />);
    expectAbsent(screen.queryByTestId('desktop-notify-banner'));
    userA.unmount();

    // B logs in on the same browser: permission is shared, the choice is not.
    render(<DesktopNotifyBanner userId="user-b" />);
    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();
    expect(isDesktopNotifyEnabled('user-b')).toBe(false);
  });
});
