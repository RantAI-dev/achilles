import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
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
});

afterEach(() => {
  GLOBAL.Notification = realNotification;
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
      expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    });
    expect(screen.getByTestId('desktop-notify-on')).toBeTruthy();
    expect(isDesktopNotifyEnabled('u-1')).toBe(true);
  });

  it('stays visible when the browser permission is refused, and does not opt the user in', async () => {
    const user = userEvent.setup();
    FakeNotification.requestPermission.mockImplementationOnce(() => {
      FakeNotification.permission = 'denied';
      return Promise.resolve<NotificationPermission>('denied');
    });
    render(<DesktopNotifyBanner userId="u-1" />);

    await user.click(screen.getByRole('button', { name: 'Enable' }));
    await waitFor(() => {
      expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    });
    expect(isDesktopNotifyEnabled('u-1')).toBe(false);
    expect(screen.queryByTestId('desktop-notify-on')).toBeNull();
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

    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    expect(window.localStorage.getItem('achilles.desktopNotify.declined.u-1')).toBe('1');

    unmount();
    const again = render(<DesktopNotifyBanner userId="u-1" />);
    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    again.unmount();

    // A different user has not declined, so they still see the prompt.
    render(<DesktopNotifyBanner userId="u-2" />);
    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();
  });

  it('shows nothing once permission is denied', () => {
    FakeNotification.permission = 'denied';
    const { unmount } = render(<DesktopNotifyBanner userId="u-1" />);
    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    expect(screen.queryByTestId('desktop-notify-on')).toBeNull();
    unmount();
  });

  it('shows nothing when the Notification API is missing', () => {
    GLOBAL.Notification = undefined;
    const { unmount } = render(<DesktopNotifyBanner userId="u-1" />);
    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    expect(screen.queryByTestId('desktop-notify-on')).toBeNull();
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
    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    expect(screen.getByTestId('desktop-notify-on')).toBeTruthy();
  });

  it('Turn off clears this user opt-in and offers Enable again', async () => {
    const user = userEvent.setup();
    FakeNotification.permission = 'granted';
    render(<DesktopNotifyBanner userId="u-1" />);
    await user.click(screen.getByRole('button', { name: 'Enable' }));

    await user.click(screen.getByRole('button', { name: 'Turn off' }));
    expect(isDesktopNotifyEnabled('u-1')).toBe(false);
    expect(screen.queryByTestId('desktop-notify-on')).toBeNull();
    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();
  });

  it('user A opts in on the shared browser, user B signs in and sees the prompt, not the on state', () => {
    FakeNotification.permission = 'granted';
    const userA = render(<DesktopNotifyBanner userId="user-a" />);
    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();
    userA.unmount();

    // A opts in.
    window.localStorage.setItem('achilles.desktopNotify.enabled.user-a', '1');
    const again = render(<DesktopNotifyBanner userId="user-a" />);
    expect(screen.getByTestId('desktop-notify-on')).toBeTruthy();
    again.unmount();

    // B logs in on the same browser: permission is shared, the choice is not.
    render(<DesktopNotifyBanner userId="user-b" />);
    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();
    expect(screen.queryByTestId('desktop-notify-on')).toBeNull();
    expect(isDesktopNotifyEnabled('user-b')).toBe(false);
  });
});
