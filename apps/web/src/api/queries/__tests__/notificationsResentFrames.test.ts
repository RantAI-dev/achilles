import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { desktopAlerts } from '../../../lib/notifications/desktopAlerts';
import type { NotificationResponse } from '../../clients/notifications';
import { createFakeBrowserWs, tick } from '../../__tests__/fakeSocket';
import { calKeys } from '../calendarKeys';
import { notificationKeys } from '../notificationKeys';
import { createNotificationSync, type NotificationPagesData } from '../notificationSync';

const EPOCH = 0;
const USER = 'u-1';
const AT = '2026-12-04T09:00:00.000Z';

function makeNotification(overrides: Partial<NotificationResponse> = {}): NotificationResponse {
  return {
    id: 'n-1',
    recipientId: USER,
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
    occurredAt: AT,
    createdAt: AT,
    ...overrides,
  };
}

/** Stand-in OS notification so the desktop-alert path (`desktopAlerts.track`) really runs. */
class FakeNotification {
  closed = false;
  onclose: (() => void) | null = null;
  close(): void {
    this.closed = true;
  }
}

interface Harness {
  qc: QueryClient;
  socket: ReturnType<Awaited<ReturnType<typeof createFakeBrowserWs>['connectAndOpen']>>;
  fake: ReturnType<typeof createFakeBrowserWs>;
  sync: ReturnType<typeof createNotificationSync>;
  notifyCalls: number;
  listInvalidations: number;
  trackCalls: string[];
  invalidations: unknown[][];
  closeWhereCalls: string[];
  restoreCloseWhere: () => void;
}

function pages(items: NotificationResponse[]): NotificationPagesData {
  return { pages: [{ data: items, nextCursor: null }], pageParams: [null] };
}

async function setup(seed: {
  unreadCount: number;
  all: NotificationResponse[];
  unreadOnly: NotificationResponse[];
}): Promise<Harness> {
  const qc = new QueryClient();
  qc.setQueryData(notificationKeys.unreadCount(EPOCH), { unreadCount: seed.unreadCount });
  qc.setQueryData(notificationKeys.list(EPOCH, false), pages(seed.all));
  qc.setQueryData(notificationKeys.list(EPOCH, true), pages(seed.unreadOnly));

  let notifyCalls = 0;
  let listInvalidations = 0;
  const invalidations: unknown[][] = [];
  const originalInvalidate = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = (filters, options) => {
    invalidations.push(filters?.queryKey ?? []);
    if (JSON.stringify(filters?.queryKey) === JSON.stringify(notificationKeys.lists(EPOCH))) {
      listInvalidations += 1;
    }
    return originalInvalidate(filters, options);
  };

  const fake = createFakeBrowserWs();
  const sync = createNotificationSync({
    ws: fake.ws,
    queryClient: qc,
    epoch: EPOCH,
    userId: USER,
    getActiveConversationId: () => null,
    resolveActor: () => null,
    onOpenNotification: () => {},
    notify: () => {
      notifyCalls += 1;
      return new FakeNotification() as unknown as Notification;
    },
  });
  sync.start();
  const socket = await fake.connectAndOpen();
  await tick();

  const closeWhereCalls: string[] = [];
  const trackCalls: string[] = [];
  const originalCloseWhere = desktopAlerts.closeWhere;
  desktopAlerts.closeWhere = (userId, shouldClose) => {
    closeWhereCalls.push(userId);
    originalCloseWhere(userId, shouldClose);
  };
  const originalTrack = desktopAlerts.track;
  desktopAlerts.track = (userId, stackKey, alert) => {
    trackCalls.push(`${userId}:${stackKey}`);
    originalTrack(userId, stackKey, alert);
  };
  return {
    qc,
    socket,
    fake,
    sync,
    get notifyCalls() {
      return notifyCalls;
    },
    get listInvalidations() {
      return listInvalidations;
    },
    get trackCalls() {
      return trackCalls;
    },
    get invalidations() {
      return invalidations;
    },
    closeWhereCalls,
    restoreCloseWhere: () => {
      desktopAlerts.closeWhere = originalCloseWhere;
      desktopAlerts.track = originalTrack;
    },
  };
}

interface Snapshot {
  unreadCount: number;
  all: Array<{ id: string; preview: string; isRead: boolean }>;
  unreadOnlyIds: string[];
  notifyCalls: number;
  listInvalidations: number;
  trackCalls: string[];
  calendarInvalidations: number;
  /** Every invalidateQueries queryKey, so run B cannot hide an extra invalidation of any key. */
  allInvalidations: string[];
  closeWhereCalls: string[];
}

function observe(h: Harness): Snapshot {
  const view = (list: NotificationResponse[] | undefined) =>
    (list ?? []).map((n) => ({ id: n.id, preview: n.preview, isRead: n.isRead }));
  return {
    unreadCount: h.qc.getQueryData<{ unreadCount: number }>(notificationKeys.unreadCount(EPOCH))
      ?.unreadCount ?? -1,
    all: view(h.qc.getQueryData<NotificationPagesData>(notificationKeys.list(EPOCH, false))?.pages[0].data),
    unreadOnlyIds: (
      h.qc.getQueryData<NotificationPagesData>(notificationKeys.list(EPOCH, true))?.pages[0].data ?? []
    ).map((n) => n.id),
    notifyCalls: h.notifyCalls,
    listInvalidations: h.listInvalidations,
    trackCalls: [...h.trackCalls],
    calendarInvalidations: h.invalidations.filter(
      (k) => JSON.stringify(k) === JSON.stringify(calKeys.eventsAll(EPOCH))
    ).length,
    allInvalidations: h.invalidations.map((k) => JSON.stringify(k)),
    closeWhereCalls: [...h.closeWhereCalls],
  };
}

type Seed = Parameters<typeof setup>[0];

/** Runs one frame type through the real socket and notification sync, `times` times. */
async function runOnce(
  seed: Seed,
  type: string,
  data: Record<string, unknown>,
  times: number
): Promise<Snapshot> {
  const h = await setup(seed);
  const frame = {
    type: 'event',
    event: { id: 'ev-resent', type, occurredAt: AT, tenantId: 'org-1', data },
  };
  try {
    // The resend arrives after the first delivery finished — the crash-and-reconnect shape.
    for (let i = 0; i < times; i++) {
      h.socket.receive(frame);
      await tick();
      await tick();
    }
    return observe(h);
  } finally {
    h.restoreCloseWhere();
    h.sync.stop();
    h.fake.ws.disconnect();
  }
}

interface ResentCase {
  type: string;
  label?: string;
  seed: Seed;
  data: Record<string, unknown>;
  check: (snap: Snapshot) => void;
}

const CASES: ResentCase[] = [
  {
    type: 'notification.created',
    seed: { unreadCount: 0, all: [], unreadOnly: [] },
    data: { notification: makeNotification(), unreadCount: 1 },
    check: (snap) => {
      expect(snap.unreadCount).toBe(1);
      expect(snap.all).toEqual([{ id: 'n-1', preview: 'Hey there', isRead: false }]);
      expect(snap.unreadOnlyIds).toEqual(['n-1']);
      expect(snap.notifyCalls).toBe(1);
    },
  },
  {
    type: 'notification.created',
    label: 'notification.created (calendar source)',
    seed: { unreadCount: 0, all: [], unreadOnly: [] },
    data: {
      notification: makeNotification({
        kind: 'calendar_rsvp',
        source: 'calendar',
        target: { type: 'calendar_event', id: 'evt-1', parentId: null },
      }),
      unreadCount: 1,
    },
    check: (snap) => {
      expect(snap.unreadCount).toBe(1);
      // notificationSync refreshes calendar event reads for a calendar-source notification.
      expect(snap.calendarInvalidations).toBe(1);
      // The desktop-alert path tracks the OS notification it showed.
      expect(snap.trackCalls).toEqual([`${USER}:n-1`]);
    },
  },
  {
    type: 'notification.updated',
    seed: {
      unreadCount: 1,
      all: [makeNotification({ preview: 'old' })],
      unreadOnly: [makeNotification({ preview: 'old' })],
    },
    data: { notification: makeNotification({ preview: 'new' }), unreadCount: 1 },
    check: (snap) => {
      expect(snap.unreadCount).toBe(1);
      expect(snap.all).toEqual([{ id: 'n-1', preview: 'new', isRead: false }]);
      expect(snap.notifyCalls).toBe(1);
    },
  },
  {
    type: 'notification.restricted',
    seed: { unreadCount: 9, all: [], unreadOnly: [] },
    data: { unreadCount: 3 },
    check: (snap) => {
      expect(snap.unreadCount).toBe(3);
      expect(snap.listInvalidations).toBe(1);
    },
  },
  {
    type: 'notification.read',
    seed: {
      unreadCount: 1,
      all: [makeNotification()],
      unreadOnly: [makeNotification()],
    },
    data: { ids: ['n-1'], unreadCount: 0 },
    check: (snap) => {
      expect(snap.unreadCount).toBe(0);
      expect(snap.all).toEqual([{ id: 'n-1', preview: 'Hey there', isRead: true }]);
      expect(snap.unreadOnlyIds).toEqual([]);
      expect(snap.closeWhereCalls).toEqual([USER]);
    },
  },
];

describe('notification resent frames (same event.id twice changes nothing)', () => {
  for (const c of CASES) {
    it(`${c.label ?? c.type}: sent twice has the same effect as sent once`, async () => {
      const once = await runOnce(c.seed, c.type, c.data, 1);
      const twice = await runOnce(c.seed, c.type, c.data, 2);
      expect(twice).toEqual(once);
      c.check(twice);
    });
  }
});
