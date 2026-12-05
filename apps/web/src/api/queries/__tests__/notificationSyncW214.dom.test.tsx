import '@testing-library/react';
import { afterEach, describe, expect, it, mock } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { API_ONLY, scriptedRuntime, tick } from '../../../auth/__tests__/fakeServer';
import { resetAllStores } from '../../../store/resetRegistry';
import { setDesktopNotifyEnabled } from '../../../lib/notifications/desktopOptIn';
import { desktopAlerts } from '../../../lib/notifications/desktopAlerts';
import { FakeLockManager } from '../../../lib/notifications/__tests__/fakeLocks';
import { notificationKeys } from '../notificationKeys';
import { createNotificationSync } from '../notificationSync';
import { useNotificationsList, useUnreadNotificationCount } from '../useNotifications';
import type { NotificationResponse } from '../../clients/notifications';
import type { WsState, WsTransport } from '../../ws';
import { AccessProvider } from '../../AccessProvider';
import { RuntimeProvider } from '../../RuntimeProvider';

function makeNotification(overrides: Partial<NotificationResponse> = {}): NotificationResponse {
  return {
    id: 'n-1',
    recipientId: 'u-1',
    kind: 'chat_dm',
    source: 'chat',
    actorId: 'a-1',
    target: { type: 'conversation', id: 'conv-1', parentId: null },
    preview: 'Hey there',
    count: 1,
    isRead: false,
    readAt: null,
    isSilent: false,
    isRestricted: false,
    occurredAt: '2026-12-04T09:00:00.000Z',
    createdAt: '2026-12-04T09:00:00.000Z',
    ...overrides,
  };
}

function createFakeWs() {
  const frameHandlers = new Set<(frame: unknown) => void>();
  const resyncHandlers = new Set<() => void>();
  let state: WsState = 'idle';
  const ws: WsTransport = {
    connect() {
      state = 'open';
    },
    disconnect() {
      state = 'closed';
    },
    send() {},
    onFrame(h) {
      frameHandlers.add(h);
      return () => frameHandlers.delete(h);
    },
    onResync(h) {
      resyncHandlers.add(h);
      return () => resyncHandlers.delete(h);
    },
    state() {
      return state;
    },
  };
  return {
    ws,
    emitFrame(frame: unknown) {
      for (const h of [...frameHandlers]) h(frame);
    },
    emitResync() {
      for (const h of [...resyncHandlers]) h();
    },
  };
}

function emitRestricted(
  fakeWs: ReturnType<typeof createFakeWs>,
  unreadCount: number
): void {
  fakeWs.emitFrame({
    type: 'event',
    event: {
      id: 'ev-restricted',
      type: 'notification.restricted',
      occurredAt: '2026-12-04T09:10:00.000Z',
      tenantId: 'org-1',
      data: { unreadCount },
    },
  });
}

function seedNotificationCache(queryClient: QueryClient): void {
  queryClient.setQueryData(notificationKeys.unreadCount(0), { unreadCount: 9 });
  queryClient.setQueryData(notificationKeys.list(0, false), {
    pages: [{ data: [], nextCursor: 'cur-0' }],
    pageParams: [null],
  });
  queryClient.setQueryData(notificationKeys.list(0, true), {
    pages: [{ data: [], nextCursor: 'cur-u' }],
    pageParams: [null],
  });
}

afterEach(async () => {
  resetAllStores();
  await tick(10);
});

describe('notification.restricted frame (W2-14)', () => {
  it('sets the badge to the frame count and invalidates the notification lists', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fakeWs = createFakeWs();
    seedNotificationCache(queryClient);

    let listFetches = 0;
    const { runtime } = scriptedRuntime(
      {
        'GET /v1/notifications?limit=30&unreadOnly=false': () => {
          listFetches += 1;
          return Response.json({ data: [makeNotification()], nextCursor: null });
        },
        'GET /v1/notifications/unread-count': () => Response.json({ unreadCount: 4 }),
      },
      { migrated: ['notifications'] }
    );
    runtime.setCapabilities(['notifications']);

    const sync = createNotificationSync({
      ws: fakeWs.ws,
      queryClient,
      epoch: 0,
      userId: 'u-1',
      getActiveConversationId: () => null,
      resolveActor: () => null,
      onOpenNotification: () => {},
    });
    sync.start();

    function Observer() {
      const unread = useUnreadNotificationCount();
      // Mounted so the list query is active and its invalidation causes a refetch.
      useNotificationsList();
      return <span data-testid="badge">{unread.data?.unreadCount ?? -1}</span>;
    }
    render(
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['notifications']} migrated={['notifications']}>
            <Observer />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId('badge').textContent).toBe('4');
      expect(listFetches).toBe(1);
    });

    await act(async () => {
      emitRestricted(fakeWs, 3);
      await tick(20);
    });

    // The badge follows the frame at once, and the invalidated lists refetch.
    expect(queryClient.getQueryData(notificationKeys.unreadCount(0))).toEqual({ unreadCount: 3 });
    await waitFor(() => {
      expect(listFetches).toBe(2);
    });

    sync.stop();
  });

  it('ignores a restricted frame that cannot be parsed', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fakeWs = createFakeWs();
    seedNotificationCache(queryClient);
    const sync = createNotificationSync({
      ws: fakeWs.ws,
      queryClient,
      epoch: 0,
      userId: 'u-1',
      getActiveConversationId: () => null,
      resolveActor: () => null,
      onOpenNotification: () => {},
    });
    sync.start();
    fakeWs.emitFrame({
      type: 'event',
      event: { id: 'ev-bad', type: 'notification.restricted', occurredAt: '', tenantId: 'o', data: {} },
    });
    expect(queryClient.getQueryData(notificationKeys.unreadCount(0))).toEqual({ unreadCount: 9 });
    sync.stop();
  });
});

class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static instances: FakeNotification[] = [];
  closed = false;
  onclick: (() => void) | null = null;
  constructor(public title: string, public options: NotificationOptions) {
    FakeNotification.instances.push(this);
  }
  close(): void {
    this.closed = true;
  }
}

function installNavigatorLocks(locks: unknown): () => void {
  const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { locks }, configurable: true });
  return () => {
    if (real) Object.defineProperty(globalThis, 'navigator', real);
  };
}

describe('OS alerts tracked by the page registry', () => {
  it('a read frame still closes the matching alert', async () => {
    FakeNotification.instances = [];
    const GLOBAL = globalThis as { Notification?: unknown };
    const realNotification = GLOBAL.Notification;
    GLOBAL.Notification = FakeNotification;
    const visibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    const restoreNavigator = installNavigatorLocks(new FakeLockManager());
    setDesktopNotifyEnabled('u-1', true);

    try {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const fakeWs = createFakeWs();
      seedNotificationCache(queryClient);
      const sync = createNotificationSync({
        ws: fakeWs.ws,
        queryClient,
        epoch: 0,
        userId: 'u-1',
        getActiveConversationId: () => null,
        resolveActor: () => ({ name: 'Jordan Lee', avatarUrl: null }),
        onOpenNotification: () => {},
      });
      sync.start();
      await Promise.resolve();

      const n1 = makeNotification({ id: 'n-1', preview: 'First' });
      fakeWs.emitFrame({
        type: 'event',
        event: {
          id: 'ev-1',
          type: 'notification.created',
          occurredAt: n1.occurredAt,
          tenantId: 'org-1',
          data: { notification: n1, unreadCount: 1 },
        },
      });
      expect(FakeNotification.instances).toHaveLength(1);

      fakeWs.emitFrame({
        type: 'event',
        event: {
          id: 'ev-2',
          type: 'notification.read',
          occurredAt: n1.occurredAt,
          tenantId: 'org-1',
          data: { ids: ['n-1'], unreadCount: 0 },
        },
      });
      expect(FakeNotification.instances[0].closed).toBe(true);
      sync.stop();
    } finally {
      GLOBAL.Notification = realNotification;
      restoreNavigator();
      if (visibility) Object.defineProperty(document, 'visibilityState', visibility);
      setDesktopNotifyEnabled('u-1', false);
    }
  });

  it('stop() closes the alerts this user still has, through the registry', async () => {
    FakeNotification.instances = [];
    desktopAlerts.closeAll();
    const GLOBAL = globalThis as { Notification?: unknown };
    const realNotification = GLOBAL.Notification;
    GLOBAL.Notification = FakeNotification;
    const visibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    const restoreNavigator = installNavigatorLocks(new FakeLockManager());
    setDesktopNotifyEnabled('u-1', true);

    try {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const fakeWs = createFakeWs();
      seedNotificationCache(queryClient);
      const sync = createNotificationSync({
        ws: fakeWs.ws,
        queryClient,
        epoch: 0,
        userId: 'u-1',
        getActiveConversationId: () => null,
        resolveActor: () => ({ name: 'Jordan Lee', avatarUrl: null }),
        onOpenNotification: () => {},
      });
      sync.start();
      await Promise.resolve();

      const n1 = makeNotification({ id: 'n-1', preview: 'First' });
      fakeWs.emitFrame({
        type: 'event',
        event: {
          id: 'ev-1',
          type: 'notification.created',
          occurredAt: n1.occurredAt,
          tenantId: 'org-1',
          data: { notification: n1, unreadCount: 1 },
        },
      });
      expect(FakeNotification.instances).toHaveLength(1);
      expect(FakeNotification.instances[0].closed).toBe(false);
      sync.stop();
      expect(FakeNotification.instances[0].closed).toBe(true);
    } finally {
      GLOBAL.Notification = realNotification;
      restoreNavigator();
      if (visibility) Object.defineProperty(document, 'visibilityState', visibility);
      setDesktopNotifyEnabled('u-1', false);
      desktopAlerts.closeAll();
    }
  });
});
