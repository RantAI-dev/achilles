import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DesktopNotifyBanner } from '../DesktopNotifyBanner';

class FakeNotification {
  static permission: NotificationPermission = 'default';
  static requestPermission = mock(() => Promise.resolve<NotificationPermission>('granted'));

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
  it('asks for permission only when Enable is clicked, then hides itself', async () => {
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
  });

  it('stores the Not now choice per user and keeps it hidden on remount', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<DesktopNotifyBanner userId="u-1" />);
    await user.click(screen.getByRole('button', { name: 'Not now' }));

    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    expect(window.localStorage.getItem('achilles.desktopNotify.declined.u-1')).toBe('1');

    unmount();
    render(<DesktopNotifyBanner userId="u-1" />);
    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();

    // A different user has not declined, so they still see the prompt.
    render(<DesktopNotifyBanner userId="u-2" />);
    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();
  });

  it('shows nothing once permission is granted', () => {
    FakeNotification.permission = 'granted';
    const { unmount } = render(<DesktopNotifyBanner userId="u-1" />);
    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    unmount();
  });

  it('shows nothing once permission is denied', () => {
    FakeNotification.permission = 'denied';
    const { unmount } = render(<DesktopNotifyBanner userId="u-1" />);
    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    unmount();
  });

  it('shows nothing when the Notification API is missing', () => {
    GLOBAL.Notification = undefined;
    const { unmount } = render(<DesktopNotifyBanner userId="u-1" />);
    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    unmount();
  });

  it('still shows the prompt for permission default, so the hidden cases above are not vacuous', () => {
    FakeNotification.permission = 'default';
    const { unmount } = render(<DesktopNotifyBanner userId="u-1" />);
    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();
    unmount();
  });
});
