import { afterEach, describe, expect, it, mock } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { API_ONLY, scriptedRuntime, tick } from '../../auth/__tests__/fakeServer';
import { resetAllStores } from '../../store/resetRegistry';
import { AccessProvider } from '../AccessProvider';
import { RuntimeProvider } from '../RuntimeProvider';
import type { NotificationResponse } from '../clients/notifications';
import type { IncomingNotifier } from '../queries/notificationSync';
import { notificationKeys } from '../queries/notificationKeys';
import { createNotificationSync } from '../queries/notificationSync';
import { setDesktopNotifyEnabled } from '../../lib/notifications/desktopOptIn';
import { FakeLockManager } from '../../lib/notifications/__tests__/fakeLocks';
import {
  flattenNotificationPages,
  useMarkAllNotificationsRead,
  useMarkNotificationRead,
  useNotificationsList,
  useNotificationSettings,
  useUnreadNotificationCount,
  useUpdateNotificationSettings,
} from '../queries/useNotifications';
import type { WsState, WsTransport } from '../ws';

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

afterEach(async () => {
  resetAllStores();
  await tick(10);
});

describe('notification React Query hooks', () => {
  it('pages cursor lists, reads unread count, marks one & all read, and updates DND settings', async () => {
    const n2 = makeNotification({ id: 'n-2', occurredAt: '2026-12-04T10:00:00.000Z', preview: 'Newer' });
    const n1 = makeNotification({ id: 'n-1', occurredAt: '2026-12-04T09:00:00.000Z', preview: 'Older' });

    const { runtime, calls } = scriptedRuntime(
      {
        'GET /v1/notifications?limit=1&unreadOnly=false': () =>
          Response.json({ data: [n2], nextCursor: 'cur-1' }),
        'GET /v1/notifications?limit=1&cursor=cur-1&unreadOnly=false': () =>
          Response.json({ data: [n1], nextCursor: null }),
        'GET /v1/notifications/unread-count': () => Response.json({ unreadCount: 2 }),
        'POST /v1/notifications/n-2/read': () => new Response(null, { status: 204 }),
        'POST /v1/notifications/read-all': () => Response.json({ unreadCount: 0 }),
        'GET /v1/notification-settings': () =>
          Response.json({ isDndEnabled: false, dndEndsAt: null, isDndActive: false }),
        'PUT /v1/notification-settings': (body) =>
          Response.json({ ...(body as object), isDndActive: true }),
      },
      { migrated: ['notifications'] }
    );
    runtime.setCapabilities(['notifications']);

    function Probe() {
      const list = useNotificationsList({ limit: 1 });
      const unread = useUnreadNotificationCount();
      const settings = useNotificationSettings();
      const markOne = useMarkNotificationRead();
      const markAll = useMarkAllNotificationsRead();
      const updateDnd = useUpdateNotificationSettings();

      const items = flattenNotificationPages(list.data);
      return (
        <div>
          <span data-testid="items">{items.map((i) => `${i.id}:${i.isRead}`).join(',')}</span>
          <span data-testid="unread">{unread.data?.unreadCount ?? -1}</span>
          <span data-testid="dnd">{String(settings.data?.isDndActive ?? false)}</span>
          <button type="button" onClick={() => void list.fetchNextPage()}>
            more
          </button>
          <button type="button" onClick={() => markOne.mutate('n-2')}>
            read-one
          </button>
          <button type="button" onClick={() => markAll.mutate(n2.occurredAt)}>
            read-all
          </button>
          <button
            type="button"
            onClick={() => updateDnd.mutate({ isDndEnabled: true, dndEndsAt: null })}
          >
            enable-dnd
          </button>
        </div>
      );
    }

    const user = userEvent.setup();
    render(
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={['notifications']} migrated={['notifications']}>
          <Probe />
        </AccessProvider>
      </RuntimeProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('items').textContent).toBe('n-2:false');
      expect(screen.getByTestId('unread').textContent).toBe('2');
    });

    await user.click(screen.getByText('more'));
    await waitFor(() => {
      expect(screen.getByTestId('items').textContent).toBe('n-2:false,n-1:false');
    });

    await user.click(screen.getByText('read-one'));
    await waitFor(() => {
      expect(screen.getByTestId('items').textContent).toBe('n-2:true,n-1:false');
      expect(screen.getByTestId('unread').textContent).toBe('1');
    });

    await user.click(screen.getByText('read-all'));
    await waitFor(() => {
      expect(screen.getByTestId('items').textContent).toBe('n-2:true,n-1:true');
      expect(screen.getByTestId('unread').textContent).toBe('0');
    });
    expect(calls.find((c) => c.key === 'POST /v1/notifications/read-all')?.body).toEqual({
      upToOccurredAt: n2.occurredAt,
    });

    await user.click(screen.getByText('enable-dnd'));
    await waitFor(() => {
      expect(screen.getByTestId('dnd').textContent).toBe('true');
    });
  });
});

describe('createNotificationSync realtime and toast rules', () => {
  it('updates cache on created/updated/read frames, refetches on resync, and gates toasts on isSilent and active conversation', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fakeWs = createFakeWs();
    let activeConversationId: string | null = null;
    const notifyMock = mock(() => {});
    const onOpen = mock(() => {});

    let unreadFromServer = 0;
    queryClient.setQueryData(notificationKeys.unreadCount(0), { unreadCount: 0 });
    queryClient.setQueryData(notificationKeys.list(0, false), {
      pages: [{ data: [], nextCursor: null }],
      pageParams: [null],
    });

    let refetchCount = 0;

    const sync = createNotificationSync({
      ws: fakeWs.ws,
      queryClient,
      epoch: 0,
      userId: 'u-1',
      getActiveConversationId: () => activeConversationId,
      resolveActor: () => ({ name: 'Jordan Lee', avatarUrl: null }),
      onOpenNotification: onOpen,
      notify: notifyMock as unknown as IncomingNotifier,
    });
    sync.start();

    const n1 = makeNotification({ id: 'n-1', preview: 'First', isSilent: false });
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

    expect(queryClient.getQueryData(notificationKeys.unreadCount(0))).toEqual({ unreadCount: 1 });
    expect(notifyMock).toHaveBeenCalledTimes(1);

    // Silent frame updates cache without showing a toast.
    const n2Silent = makeNotification({
      id: 'n-2',
      preview: 'Quiet',
      isSilent: true,
      target: { type: 'conversation', id: 'conv-2', parentId: null },
      occurredAt: '2026-12-04T09:05:00.000Z',
    });
    fakeWs.emitFrame({
      type: 'event',
      event: {
        id: 'ev-2',
        type: 'notification.created',
        occurredAt: n2Silent.occurredAt,
        tenantId: 'org-1',
        data: { notification: n2Silent, unreadCount: 2 },
      },
    });
    expect(queryClient.getQueryData(notificationKeys.unreadCount(0))).toEqual({ unreadCount: 2 });
    expect(notifyMock).toHaveBeenCalledTimes(1);

    // Viewing the target conversation in Chat suppresses the toast on notification.updated.
    activeConversationId = 'conv-1';
    const n1Updated = { ...n1, count: 2, preview: 'Second', isSilent: false, occurredAt: '2026-12-04T09:06:00.000Z' };
    fakeWs.emitFrame({
      type: 'event',
      event: {
        id: 'ev-3',
        type: 'notification.updated',
        occurredAt: n1Updated.occurredAt,
        tenantId: 'org-1',
        data: { notification: n1Updated, unreadCount: 2 },
      },
    });
    expect(notifyMock).toHaveBeenCalledTimes(1);

    // Viewing a different conversation shows the toast for a non-silent frame.
    activeConversationId = 'conv-other';
    const n3 = makeNotification({
      id: 'n-3',
      kind: 'chat_mention',
      target: { type: 'message', id: 'msg-1', parentId: 'conv-3' },
      isSilent: false,
      occurredAt: '2026-12-04T09:07:00.000Z',
    });
    fakeWs.emitFrame({
      type: 'event',
      event: {
        id: 'ev-4',
        type: 'notification.created',
        occurredAt: n3.occurredAt,
        tenantId: 'org-1',
        data: { notification: n3, unreadCount: 3 },
      },
    });
    expect(notifyMock).toHaveBeenCalledTimes(2);

    // notification.read updates unreadCount and list read state.
    fakeWs.emitFrame({
      type: 'event',
      event: {
        id: 'ev-5',
        type: 'notification.read',
        occurredAt: '2026-12-04T09:08:00.000Z',
        tenantId: 'org-1',
        data: { ids: ['n-1'], upToOccurredAt: null, unreadCount: 2 },
      },
    });
    expect(queryClient.getQueryData(notificationKeys.unreadCount(0))).toEqual({ unreadCount: 2 });

    // Resync invalidates/refetches unreadCount and list via the real hook and transport.
    unreadFromServer = 5;
    const { runtime: resyncRuntime, calls: resyncCalls } = scriptedRuntime(
      {
        'GET /v1/notifications/unread-count': () => {
          refetchCount += 1;
          return Response.json({ unreadCount: unreadFromServer });
        },
      },
      { migrated: ['notifications'] }
    );
    resyncRuntime.setCapabilities(['notifications']);

    function Observer() {
      const q = useUnreadNotificationCount();
      return <span data-testid="resync-unread">{q.data?.unreadCount ?? -1}</span>;
    }
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider runtime={resyncRuntime}>
          <AccessProvider
            config={API_ONLY}
            capabilities={['notifications']}
            migrated={['notifications']}
          >
            <Observer />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId('resync-unread').textContent).toBe('2');
    });
    const callsBefore = resyncCalls.length;
    await act(async () => {
      fakeWs.emitResync();
      await tick(20);
    });
    await waitFor(() => {
      expect(refetchCount).toBeGreaterThanOrEqual(1);
      expect(resyncCalls.length).toBeGreaterThan(callsBefore);
      expect(screen.getByTestId('resync-unread').textContent).toBe('5');
    });

    unmount();
    sync.stop();
  });
});

describe('useNotificationSettings DND end timer', () => {
  it('clamps a DND end beyond the timer limit, reschedules, and refetches once DND ends', async () => {
    const MAX_TIMEOUT_MS = 2147483647;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const realDateNow = Date.now;
    let nowMs = Date.parse('2026-12-04T09:00:00.000Z');
    const endsMs = nowMs + 100 * 24 * 60 * 60 * 1000;
    const timers: Array<{ id: number; run: () => void; delay: number }> = [];
    let nextId = 1;

    Date.now = () => nowMs;
    // Capture only the clamped DND hop; every other timer (query batching, GC) runs for real.
    globalThis.setTimeout = ((
      run: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const ms = delay ?? 0;
      if (ms < MAX_TIMEOUT_MS) {
        return realSetTimeout(
          run as (...args: never[]) => void,
          ms,
          ...args
        );
      }
      const id = nextId++;
      timers.push({ id, run: () => run(...args), delay: ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: unknown) => {
      const idx = timers.findIndex((t) => t.id === handle);
      if (idx >= 0) {
        timers.splice(idx, 1);
      } else {
        realClearTimeout(handle);
      }
    }) as typeof clearTimeout;

    try {
      let fetches = 0;
      const { runtime } = scriptedRuntime(
        {
          'GET /v1/notification-settings': () => {
            fetches += 1;
            if (fetches === 1) {
              return Response.json({
                isDndEnabled: true,
                dndEndsAt: new Date(endsMs).toISOString(),
                isDndActive: true,
              });
            }
            return Response.json({ isDndEnabled: true, dndEndsAt: null, isDndActive: false });
          },
        },
        { migrated: ['notifications'] }
      );
      runtime.setCapabilities(['notifications']);

      let active: boolean | undefined;
      function Probe() {
        const settings = useNotificationSettings();
        active = settings.data?.isDndActive;
        return null;
      }
      render(
        <RuntimeProvider runtime={runtime}>
          <AccessProvider
            config={API_ONLY}
            capabilities={['notifications']}
            migrated={['notifications']}
          >
            <Probe />
          </AccessProvider>
        </RuntimeProvider>
      );

      await act(async () => {
        await tick(20);
      });
      expect(active).toBe(true);

      const fireDndTimer = () => {
        const idx = timers.findIndex((t) => t.delay === MAX_TIMEOUT_MS);
        expect(idx).toBeGreaterThanOrEqual(0);
        const [timer] = timers.splice(idx, 1);
        act(() => {
          timer.run();
        });
      };

      // The DND end is ~100 days out, so the timer must be clamped instead of never set.
      expect(timers.some((t) => t.delay === MAX_TIMEOUT_MS)).toBe(true);
      expect(timers.some((t) => t.delay === endsMs - nowMs + 50)).toBe(false);

      // The clamped timer fires while DND is still active: a new timer must follow.
      fireDndTimer();
      expect(timers.some((t) => t.delay === MAX_TIMEOUT_MS)).toBe(true);
      expect(fetches).toBe(1);

      // Past the DND end, the rescheduled timer refetches the settings.
      nowMs = endsMs + 1000;
      fireDndTimer();
      await act(async () => {
        await tick(20);
      });
      expect(fetches).toBe(2);
      expect(active).toBe(false);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      Date.now = realDateNow;
    }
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

/** Replaces `globalThis.navigator` with one that has the given lock manager; returns a restore. */
function installNavigatorLocks(locks: unknown): () => void {
  const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { locks }, configurable: true });
  return () => {
    if (real) Object.defineProperty(globalThis, 'navigator', real);
  };
}

function hiddenDocument(): () => void {
  const visibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  return () => {
    if (visibility) Object.defineProperty(document, 'visibilityState', visibility);
  };
}

function seedNotificationCache(queryClient: QueryClient): void {
  queryClient.setQueryData(notificationKeys.unreadCount(0), { unreadCount: 0 });
  queryClient.setQueryData(notificationKeys.list(0, false), {
    pages: [{ data: [], nextCursor: null }],
    pageParams: [null],
  });
}

function emitCreated(fakeWs: ReturnType<typeof createFakeWs>, n: NotificationResponse): void {
  fakeWs.emitFrame({
    type: 'event',
    event: {
      id: `ev-${n.id}`,
      type: 'notification.created',
      occurredAt: n.occurredAt,
      tenantId: 'org-1',
      data: { notification: n, unreadCount: 1 },
    },
  });
}

describe('createNotificationSync OS alerts without an injected notifier', () => {
  it('shows an OS alert through the lock, closes it on a read frame, and closes what is left on stop', async () => {
    FakeNotification.instances = [];
    const GLOBAL = globalThis as { Notification?: unknown };
    const realNotification = GLOBAL.Notification;
    GLOBAL.Notification = FakeNotification;
    const restoreDocument = hiddenDocument();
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
      emitCreated(fakeWs, n1);
      expect(FakeNotification.instances).toHaveLength(1);
      expect(FakeNotification.instances[0].title).toBe('Jordan Lee');
      expect(FakeNotification.instances[0].closed).toBe(false);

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

      const n2 = makeNotification({ id: 'n-2', preview: 'Second', occurredAt: '2026-12-04T09:10:00.000Z' });
      emitCreated(fakeWs, n2);
      expect(FakeNotification.instances[1].closed).toBe(false);
      sync.stop();
      expect(FakeNotification.instances[1].closed).toBe(true);
    } finally {
      GLOBAL.Notification = realNotification;
      restoreNavigator();
      restoreDocument();
      setDesktopNotifyEnabled('u-1', false);
    }
  });

  it('two hidden tabs: the very first frame gives exactly one OS alert, with no flush after it', async () => {
    FakeNotification.instances = [];
    const GLOBAL = globalThis as { Notification?: unknown };
    const realNotification = GLOBAL.Notification;
    GLOBAL.Notification = FakeNotification;
    const restoreDocument = hiddenDocument();
    const restoreNavigator = installNavigatorLocks(new FakeLockManager());
    setDesktopNotifyEnabled('u-1', true);

    const syncs: Array<{ stop(): void }> = [];
    try {
      const fakeWsA = createFakeWs();
      const fakeWsB = createFakeWs();
      const queryClientA = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const queryClientB = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      seedNotificationCache(queryClientA);
      seedNotificationCache(queryClientB);
      const common = {
        epoch: 0,
        userId: 'u-1',
        getActiveConversationId: () => null,
        resolveActor: () => ({ name: 'Jordan Lee', avatarUrl: null }),
        onOpenNotification: () => {},
      };
      const syncA = createNotificationSync({ ...common, ws: fakeWsA.ws, queryClient: queryClientA });
      const syncB = createNotificationSync({ ...common, ws: fakeWsB.ws, queryClient: queryClientB });
      syncs.push(syncA, syncB);
      syncA.start();
      syncB.start();
      // One microtask: enough for the first tab's lock grant, which the frame below relies on.
      await Promise.resolve();

      const n1 = makeNotification({ id: 'n-1', preview: 'First' });
      emitCreated(fakeWsA, n1);
      emitCreated(fakeWsB, n1);
      expect(FakeNotification.instances).toHaveLength(1);
    } finally {
      for (const sync of syncs) sync.stop();
      GLOBAL.Notification = realNotification;
      restoreNavigator();
      restoreDocument();
      setDesktopNotifyEnabled('u-1', false);
    }
  });

  it('ignores a frame for another user and warns instead of throwing', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fakeWs = createFakeWs();
    seedNotificationCache(queryClient);
    const warn = mock(() => {});
    const realWarn = console.warn;
    console.warn = warn as unknown as typeof console.warn;
    const notifyMock = mock(() => null);
    try {
      const sync = createNotificationSync({
        ws: fakeWs.ws,
        queryClient,
        epoch: 0,
        userId: 'u-1',
        getActiveConversationId: () => null,
        resolveActor: () => null,
        onOpenNotification: () => {},
        notify: notifyMock as unknown as IncomingNotifier,
      });
      sync.start();
      emitCreated(fakeWs, makeNotification({ id: 'n-9', recipientId: 'u-2' }));
      expect(notifyMock).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(queryClient.getQueryData(notificationKeys.unreadCount(0))).toEqual({ unreadCount: 0 });
      sync.stop();
    } finally {
      console.warn = realWarn;
    }
  });
});
