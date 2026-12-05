import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DesktopNotifyBanner } from '../DesktopNotifyBanner';
import { DesktopNotifySetting } from '../DesktopNotifySetting';
import { NotificationPanel, type NotificationPanelProps } from '../NotificationPanel';
import { isDesktopDeclined, isDesktopNotifyEnabled } from '../../../lib/notifications/desktopOptIn';

const BLOCKED_TEXT =
  "Your browser blocks notifications for this site. Allow them in the browser's site settings, then reload.";

function makePanelProps(overrides: Partial<NotificationPanelProps> = {}): NotificationPanelProps {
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

describe('desktop notifications controls in the notification panel', () => {
  it('permission default and no choice made: the banner is the only control', () => {
    render(<NotificationPanel {...makePanelProps({ currentUserId: 'u-1' })} />);

    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();
    expect(screen.queryByTestId('desktop-notify-setting')).toBeNull();
  });

  it('permission default and declined: the Turn on setting row is the only control', () => {
    window.localStorage.setItem('achilles.desktopNotify.declined.u-1', '1');
    render(<NotificationPanel {...makePanelProps({ currentUserId: 'u-1' })} />);

    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    expect(screen.getByTestId('desktop-notify-setting')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn on desktop notifications' })).toBeTruthy();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('permission granted and not opted in: the banner is the only control', () => {
    FakeNotification.permission = 'granted';
    render(<NotificationPanel {...makePanelProps({ currentUserId: 'u-1' })} />);

    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();
    expect(screen.queryByTestId('desktop-notify-setting')).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('permission granted and opted in: the on switch is the only control', () => {
    FakeNotification.permission = 'granted';
    window.localStorage.setItem('achilles.desktopNotify.enabled.u-1', '1');
    render(<NotificationPanel {...makePanelProps({ currentUserId: 'u-1' })} />);

    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    expect(screen.getByTestId('desktop-notify-setting')).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Desktop notifications' }).getAttribute('aria-checked')).toBe('true');
  });

  it('permission denied: the blocked text is the only control', () => {
    FakeNotification.permission = 'denied';
    render(<NotificationPanel {...makePanelProps({ currentUserId: 'u-1' })} />);

    expect(screen.getByText(BLOCKED_TEXT)).toBeTruthy();
    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    // No control inside the setting row itself; the header's DND menu button is unrelated.
    expect(screen.getByTestId('desktop-notify-setting').querySelector('button, [role="switch"]')).toBeNull();
  });

  it('without the Notification API neither control shows', () => {
    GLOBAL.Notification = undefined;
    render(<NotificationPanel {...makePanelProps({ currentUserId: 'u-1' })} />);

    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    expect(screen.queryByTestId('desktop-notify-setting')).toBeNull();
  });

  it('Enable swaps the banner for the setting row with the switch on', async () => {
    const user = userEvent.setup();
    render(<NotificationPanel {...makePanelProps({ currentUserId: 'u-1' })} />);
    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Enable' }));

    await waitFor(() => {
      expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    });
    const row = screen.getByTestId('desktop-notify-setting');
    expect(row.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true');
    expect(isDesktopNotifyEnabled('u-1')).toBe(true);
  });

  it('Not now swaps the banner for the setting row and keeps the banner hidden', async () => {
    const user = userEvent.setup();
    render(<NotificationPanel {...makePanelProps({ currentUserId: 'u-1' })} />);

    await user.click(screen.getByRole('button', { name: 'Not now' }));

    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
    expect(screen.getByTestId('desktop-notify-setting')).toBeTruthy();
    expect(isDesktopDeclined('u-1')).toBe(true);
  });

  it('turning the switch off keeps the setting row and the banner never comes back', async () => {
    const user = userEvent.setup();
    FakeNotification.permission = 'granted';
    render(<NotificationPanel {...makePanelProps({ currentUserId: 'u-1' })} />);

    // First visit: the banner prompt. Enable opts this user in.
    await user.click(screen.getByRole('button', { name: 'Enable' }));
    await waitFor(() => {
      expect(screen.getByRole('switch', { name: 'Desktop notifications' }).getAttribute('aria-checked')).toBe('true');
    });

    await user.click(screen.getByRole('switch', { name: 'Desktop notifications' }));

    expect(isDesktopNotifyEnabled('u-1')).toBe(false);
    expect(isDesktopDeclined('u-1')).toBe(true);
    expect(screen.getByRole('switch', { name: 'Desktop notifications' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByTestId('desktop-notify-banner')).toBeNull();
  });

  it('the setting row follows a permission the banner just requested', async () => {
    // The two rows rendered together, as one panel used to: the grant from the banner's Enable
    // must reach the setting without a remount.
    const user = userEvent.setup();
    render(
      <>
        <DesktopNotifySetting userId="u-1" />
        <DesktopNotifyBanner userId="u-1" />
      </>
    );
    expect(screen.getByRole('button', { name: 'Turn on desktop notifications' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Enable' }));

    await waitFor(() => {
      expect(screen.getByRole('switch', { name: 'Desktop notifications' })).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: 'Turn on desktop notifications' })).toBeNull();
    expect(screen.getByRole('switch', { name: 'Desktop notifications' }).getAttribute('aria-checked')).toBe('true');
  });
});
