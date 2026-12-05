import '@testing-library/react';
import { afterEach, describe, expect, it } from 'bun:test';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { API_ONLY, scriptedRuntime, tick } from '../../../auth/__tests__/fakeServer';
import { resetAllStores } from '../../../store/resetRegistry';
import type { NotificationResponse } from '../../clients/notifications';
import { flattenNotificationPages, useNotificationsList } from '../useNotifications';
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

afterEach(async () => {
  resetAllStores();
  await tick(10);
});

describe('flattenNotificationPages merges repeated rows', () => {
  it('shows a row repeated on a later page once, keeping the copy with the later occurredAt', () => {
    const older = makeNotification({ id: 'n-1', occurredAt: '2026-12-04T09:00:00.000Z', count: 1, preview: 'hello' });
    const newer = makeNotification({ id: 'n-1', occurredAt: '2026-12-04T11:00:00.000Z', count: 2, preview: 'bumped' });
    const n2 = makeNotification({ id: 'n-2', occurredAt: '2026-12-04T10:00:00.000Z' });
    const n3 = makeNotification({ id: 'n-3', occurredAt: '2026-12-04T08:00:00.000Z' });

    const merged = flattenNotificationPages({
      pages: [
        // Page 1 holds the row as it was before the bump; the row then moved and page 2
        // repeats it in its bumped copy, which must win.
        { data: [older, n2], nextCursor: 'cur-1' },
        { data: [newer, n3], nextCursor: null },
      ],
      pageParams: [null, 'cur-1'],
    });

    expect(merged.map((n) => n.id)).toEqual(['n-1', 'n-2', 'n-3']);
    expect(merged[0]).toMatchObject({ count: 2, preview: 'bumped' });
  });

  it('orders the merged rows newest first even when a moved row sits on a later page', () => {
    const bumped = makeNotification({ id: 'n-1', occurredAt: '2026-12-04T13:00:00.000Z' });
    const mid = makeNotification({ id: 'n-2', occurredAt: '2026-12-04T10:00:00.000Z' });
    const top = makeNotification({ id: 'n-3', occurredAt: '2026-12-04T12:00:00.000Z' });

    const merged = flattenNotificationPages({
      pages: [
        { data: [mid], nextCursor: 'cur-1' },
        { data: [bumped], nextCursor: null },
        { data: [top], nextCursor: null },
      ],
      pageParams: [null, 'cur-1', 'cur-2'],
    });

    expect(merged.map((n) => n.id)).toEqual(['n-1', 'n-3', 'n-2']);
  });
});

describe('useNotificationsList cursor reset', () => {
  it('refetches page 1 without an error when a next page answers 400 on cursor', async () => {
    const n2 = makeNotification({ id: 'n-2', occurredAt: '2026-12-04T10:00:00.000Z' });
    const n1 = makeNotification({ id: 'n-1', occurredAt: '2026-12-04T09:00:00.000Z', preview: 'Older' });
    let page1Fetches = 0;

    const { runtime } = scriptedRuntime(
      {
        'GET /v1/notifications?limit=1&unreadOnly=false': () => {
          page1Fetches += 1;
          return Response.json({ data: [n2], nextCursor: 'stale-cursor' });
        },
        'GET /v1/notifications?limit=1&cursor=stale-cursor&unreadOnly=false': () =>
          Response.json(
            {
              error: {
                code: 'invalid_request',
                message: 'Start again from the first page.',
                requestId: 'req-1',
                errors: [{ field: 'cursor', code: 'invalid', message: 'Start again from the first page.' }],
              },
            },
            { status: 400 }
          ),
      },
      { migrated: ['notifications'] }
    );
    runtime.setCapabilities(['notifications']);

    let lastError: unknown = null;
    function Probe() {
      const list = useNotificationsList({ limit: 1 });
      lastError = list.error;
      const items = flattenNotificationPages(list.data);
      return (
        <div>
          <span data-testid="items">{items.map((i) => i.id).join(',')}</span>
          <span data-testid="error">{list.isError ? 'shown' : 'none'}</span>
          <button type="button" onClick={() => void list.fetchNextPage()}>
            more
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
      expect(screen.getByTestId('items').textContent).toBe('n-2');
    });

    await user.click(screen.getByText('more'));
    await waitFor(() => {
      // Page 1 was fetched again, so the whole list is back, with no error shown.
      expect(page1Fetches).toBe(2);
      expect(screen.getByTestId('items').textContent).toBe('n-2');
      expect(screen.getByTestId('error').textContent).toBe('none');
    });
    expect(lastError).toBeNull();
  });

  it('a cursor error that is not a 400 on the cursor field propagates as an error', async () => {
    const n2 = makeNotification({ id: 'n-2' });
    const { runtime } = scriptedRuntime(
      {
        'GET /v1/notifications?limit=1&unreadOnly=false': () =>
          Response.json({ data: [n2], nextCursor: 'cur-1' }),
        'GET /v1/notifications?limit=1&cursor=cur-1&unreadOnly=false': () =>
          Response.json(
            { error: { code: 'internal', message: 'boom', requestId: 'req-2' } },
            { status: 500 }
          ),
      },
      { migrated: ['notifications'] }
    );
    runtime.setCapabilities(['notifications']);

    function Probe() {
      const list = useNotificationsList({ limit: 1 });
      return (
        <div>
          <span data-testid="error">{list.isError ? 'shown' : 'none'}</span>
          <button type="button" onClick={() => void list.fetchNextPage()}>
            more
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

    await user.click(screen.getByText('more'));
    await waitFor(() => {
      expect(screen.getByTestId('error').textContent).toBe('shown');
    });
  });
});
