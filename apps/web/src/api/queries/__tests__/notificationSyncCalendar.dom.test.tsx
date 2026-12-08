// A calendar RSVP/proposal notification refreshes the calendar event reads, so an open
// popover or a focus-opened event is never stale.
import '@testing-library/react';
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { tick } from '../../../auth/__tests__/fakeServer';
import { resetAllStores } from '../../../store/resetRegistry';
import { notificationKeys } from '../notificationKeys';
import { createNotificationSync } from '../notificationSync';
import type { NotificationResponse } from '../../clients/notifications';
import type { WsState, WsTransport } from '../../ws';

const EPOCH = 0;
const EVENT_ID = '0193b2c4-0000-7000-8000-0000000000e1';

function makeNotification(overrides: Partial<NotificationResponse> = {}): NotificationResponse {
  return {
    id: 'n-cal-1',
    recipientId: 'u-1',
    kind: 'calendar_time_proposed',
    source: 'calendar',
    actorId: 'chris-1',
    target: { type: 'calendar_event', id: EVENT_ID, parentId: null },
    preview: 'New time proposed: Weekly product sync',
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
  };
}

afterEach(async () => {
  resetAllStores();
  await tick(10);
});

function startSync(queryClient: QueryClient) {
  const fakeWs = createFakeWs();
  queryClient.setQueryData(notificationKeys.unreadCount(EPOCH), { unreadCount: 9 });
  queryClient.setQueryData(notificationKeys.list(EPOCH, false), {
    pages: [{ data: [], nextCursor: null }],
    pageParams: [null],
  });
  queryClient.setQueryData(notificationKeys.list(EPOCH, true), {
    pages: [{ data: [], nextCursor: null }],
    pageParams: [null],
  });
  const sync = createNotificationSync({
    ws: fakeWs.ws,
    queryClient,
    epoch: EPOCH,
    userId: 'u-1',
    getActiveConversationId: () => null,
    resolveActor: () => null,
    onOpenNotification: () => {},
    notify: () => null,
  });
  sync.start();
  return fakeWs;
}

function emitCalendarFrame(fakeWs: ReturnType<typeof createFakeWs>, n: NotificationResponse) {
  fakeWs.emitFrame({
    type: 'event',
    event: {
      id: 'ev-cal-1',
      type: 'notification.created',
      occurredAt: '2026-12-04T09:10:00.000Z',
      tenantId: 'org-1',
      data: { notification: n, unreadCount: 10 },
    },
  });
}

describe('calendar notification frames', () => {
  it('invalidates the single-event and window event queries', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fakeWs = startSync(queryClient);
    queryClient.setQueryData(['cal', EPOCH, 'events', 'one', EVENT_ID], { id: EVENT_ID, stale: true });
    queryClient.setQueryData(['cal', EPOCH, 'events', '2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z'], [{ id: EVENT_ID }]);

    emitCalendarFrame(fakeWs, makeNotification());

    await tick(10);
    expect(queryClient.getQueryState(['cal', EPOCH, 'events', 'one', EVENT_ID])?.isInvalidated).toBe(true);
    expect(
      queryClient.getQueryState(['cal', EPOCH, 'events', '2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z'])?.isInvalidated
    ).toBe(true);
  });

  it('a chat notification does not touch the calendar event queries', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fakeWs = startSync(queryClient);
    queryClient.setQueryData(['cal', EPOCH, 'events', 'one', EVENT_ID], { id: EVENT_ID });

    emitCalendarFrame(
      fakeWs,
      makeNotification({ kind: 'chat_dm', source: 'chat', target: { type: 'conversation', id: 'conv-1', parentId: null } })
    );

    await tick(10);
    expect(queryClient.getQueryState(['cal', EPOCH, 'events', 'one', EVENT_ID])?.isInvalidated).toBe(false);
  });
});
