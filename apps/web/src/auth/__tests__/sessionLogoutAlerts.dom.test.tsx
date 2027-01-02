import '@testing-library/react';
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { desktopAlerts } from '../../lib/notifications/desktopAlerts';
import { watchLogout } from '../../lib/notifications/desktopAlerts';
import { SessionProvider } from '../SessionProvider';
import { useSession } from '../SessionContext';
import { resetAllStores } from '../../store/resetRegistry';
import type { AppRuntime } from '../../api/runtime';

const ME = {
  capabilities: [],
  organization: { id: 'org-1', name: 'Achilles', slug: 'achilles', role: 'member' },
  user: { id: 'user-1', displayName: 'Ada Lovelace', email: 'ada@lovelace.dev' },
} as unknown as Parameters<typeof SessionProvider>[0]['me'];

class FakeNotification {
  closed = false;
  onclose: (() => void) | null = null;
  constructor(public title: string, public options: NotificationOptions) {}
  close(): void {
    this.closed = true;
    this.onclose?.();
  }
}

function trackAlert(userId: string, id: string): FakeNotification {
  const notification = new FakeNotification(id, { tag: `${userId}:${id}` });
  desktopAlerts.track(userId, id, {
    notification: notification as unknown as Notification,
    notificationId: id,
    occurredAt: '2026-12-04T09:00:00.000Z',
  });
  return notification;
}

function fakeRuntime(): AppRuntime {
  return {
    router: {
      auth: {
        request: async <T,>() => undefined as T,
      },
    },
  } as unknown as AppRuntime;
}

afterEach(() => {
  desktopAlerts.closeAll();
  resetAllStores();
});

describe('signOut closes OS alerts', () => {
  it('closes the signed-in user’s tracked alerts before the session clears', async () => {
    const mine = trackAlert('user-1', 'n-mine');
    const other = trackAlert('user-2', 'n-other');

    function Probe() {
      const { signOut } = useSession();
      return (
        <button type="button" onClick={() => void signOut()}>
          sign out
        </button>
      );
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionProvider me={ME} runtime={fakeRuntime()} navigate={() => {}}>
          <Probe />
        </SessionProvider>
      </QueryClientProvider>
    );

    await userEvent.click(screen.getByRole('button', { name: 'sign out' }));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(mine.closed).toBe(true);
    expect(other.closed).toBe(false);
  });

  it('broadcasts a logout message that closes the user’s alerts in another tab', async () => {
    // The other tab: same user, its own tracked alert, watching the presence bus.
    const theirs = trackAlert('user-1', 'n-theirs');
    const stop = watchLogout('user-1', (userId) => desktopAlerts.closeAllFor(userId));

    function Probe() {
      const { signOut } = useSession();
      return (
        <button type="button" onClick={() => void signOut()}>
          sign out
        </button>
      );
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionProvider me={ME} runtime={fakeRuntime()} navigate={() => {}}>
          <Probe />
        </SessionProvider>
      </QueryClientProvider>
    );

    await userEvent.click(screen.getByRole('button', { name: 'sign out' }));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(theirs.closed).toBe(true);
    stop();
  });

  it('closes this person’s alerts before the logout request, broadcasts once, and navigates after it', async () => {
    const events: string[] = [];
    const mine = trackAlert('user-1', 'n-order');
    mine.onclose = () => events.push('alert closed');
    const stop = watchLogout('user-1', () => events.push('broadcast'));
    const runtime = {
      router: {
        auth: {
          request: async <T,>(req: { method: string; path: string }) => {
            events.push(`request ${req.method} ${req.path}`);
            return undefined as T;
          },
        },
      },
    } as unknown as AppRuntime;

    function Probe() {
      const { signOut } = useSession();
      return (
        <button type="button" onClick={() => void signOut()}>
          sign out
        </button>
      );
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionProvider me={ME} runtime={runtime} navigate={(to) => events.push(`navigate ${to}`)}>
          <Probe />
        </SessionProvider>
      </QueryClientProvider>
    );

    await userEvent.click(screen.getByRole('button', { name: 'sign out' }));
    await waitFor(() => expect(events).toContain('navigate /login'));
    await waitFor(() => expect(events).toContain('broadcast'));
    stop();
    // The bus delivers the broadcast after the request has gone out, at no fixed place in the list,
    // so only that it happened once is held; everything else is held in its exact order.
    expect(events.filter((event) => event === 'broadcast').length).toBe(1);
    expect(events.filter((event) => event !== 'broadcast')).toEqual([
      'alert closed',
      'request POST /v1/auth/logout',
      'navigate /login',
    ]);
  });
});
