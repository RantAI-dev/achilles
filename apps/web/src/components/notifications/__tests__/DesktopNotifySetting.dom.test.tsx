import '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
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

describe('DesktopNotifySetting', () => {
  it('from the declined state, the button asks the browser, opts in, and the banner stays hidden', async () => {
    const user = userEvent.setup();
    window.localStorage.setItem('achilles.desktopNotify.declined.u-1', '1');
    render(
      <>
        <DesktopNotifySetting userId="u-1" />
        <DesktopNotifyBanner userId="u-1" />
      </>
    );

    // Declined: no banner prompt, but the setting row always shows its button.
    expectAbsent(screen.queryByTestId('desktop-notify-banner'));
    const button = screen.getByRole('button', { name: 'Turn on desktop notifications' });
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();

    await user.click(button);
    expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(isDesktopNotifyEnabled('u-1')).toBe(true);
    });
    // The declined flag is cleared and the banner does not return.
    expect(isDesktopDeclined('u-1')).toBe(false);
    expectAbsent(screen.queryByTestId('desktop-notify-banner'));
    expect(screen.getByRole('switch', { name: 'Desktop notifications' })).toBeTruthy();
  });

  it('shows the blocked text and no button when the browser denies the permission', () => {
    FakeNotification.permission = 'denied';
    render(<DesktopNotifySetting key="u-1" userId="u-1" />);

    expect(screen.getByText(BLOCKED_TEXT)).toBeTruthy();
    expectAbsent(screen.queryByRole('button'));
    expectAbsent(screen.queryByRole('switch'));
  });

  it('renders nothing when the Notification API is missing', () => {
    GLOBAL.Notification = undefined;
    const { container } = render(<DesktopNotifySetting key="u-1" userId="u-1" />);
    expect(container.firstChild).toBeNull();
  });

  it('with permission granted, the switch turns this user’s alerts on and off', async () => {
    const user = userEvent.setup();
    FakeNotification.permission = 'granted';
    render(<DesktopNotifySetting key="u-1" userId="u-1" />);

    const on = screen.getByRole('switch', { name: 'Desktop notifications' });
    expect(on.getAttribute('aria-checked')).toBe('false');
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();

    await user.click(on);
    expect(isDesktopNotifyEnabled('u-1')).toBe(true);
    expect(screen.getByRole('switch', { name: 'Desktop notifications' }).getAttribute('aria-checked')).toBe('true');

    await user.click(screen.getByRole('switch', { name: 'Desktop notifications' }));
    expect(isDesktopNotifyEnabled('u-1')).toBe(false);
  });

  it('keeps the choice per user: another user starts from the prompt', async () => {
    const user = userEvent.setup();
    FakeNotification.permission = 'granted';
    const first = render(<DesktopNotifySetting key="u-1" userId="u-1" />);
    await user.click(screen.getByRole('switch', { name: 'Desktop notifications' }));
    expect(isDesktopNotifyEnabled('u-1')).toBe(true);
    first.unmount();

    render(<DesktopNotifySetting key="u-2" userId="u-2" />);
    expect(screen.getByRole('switch', { name: 'Desktop notifications' }).getAttribute('aria-checked')).toBe('false');
    expect(isDesktopNotifyEnabled('u-2')).toBe(false);
  });

  it('with permission granted and no opt-in yet, the panel shows the banner, not the setting row', () => {
    FakeNotification.permission = 'granted';
    render(
      <NotificationPanel
        {...makePanelProps({ currentUserId: 'u-1' })}
      />
    );

    // The first-time banner is the only desktop control until the user opts in.
    expect(screen.getByText('Notifications')).toBeTruthy();
    expect(screen.getByTestId('desktop-notify-banner')).toBeTruthy();
    expectAbsent(screen.queryByTestId('desktop-notify-setting'));
    expectAbsent(screen.queryByRole('switch'));
  });
});
