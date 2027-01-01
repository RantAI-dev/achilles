import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AccessProvider } from '../../../../../api/AccessProvider';
import type { TransportRequest } from '../../../../../api/http';
import { RuntimeProvider } from '../../../../../api/RuntimeProvider';
import {
  API_ONLY,
  ME,
  envelope,
  scriptedRuntime,
  type Route,
} from '../../../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../../../components/ui/tooltip';
import { emptyDataSource } from '../../../../../data/emptySnapshot';
import { AchillesProvider, useAchilles } from '../../../../../store/AchillesContext';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { useCalendarUiStore } from '../../../../../store/calendarUiStore';
import { detailOf, T0 } from '../../items/__tests__/mockFixtures';
import { ServerScheduleTime } from '..';

const ITEM_ID = '0193b2c4-6666-7666-8666-666666666662';
const CONFLICT_WINDOW =
  'GET /v1/calendar/events?fromAt=2026-12-12T00%3A00%3A00.000Z&toAt=2026-12-15T00%3A00%3A00.000Z&limit=200';

function ok(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r-test' },
  });
}

function instrument(runtime: ReturnType<typeof scriptedRuntime>['runtime']) {
  const requests: TransportRequest[] = [];
  const original = runtime.router.forFeature.bind(runtime.router);
  runtime.router.forFeature = ((key) => {
    const transport = original(key);
    return {
      request: async <T,>(req: TransportRequest): Promise<T> => {
        requests.push(req);
        return transport.request<T>(req);
      },
    };
  }) as typeof runtime.router.forFeature;
  return requests;
}

let latestApp: ReturnType<typeof useAchilles> | null = null;

function Probe() {
  latestApp = useAchilles();
  return null;
}

function makeItem() {
  return detailOf(ITEM_ID, 'WRK-2', {
    title: 'Checkout visual regression',
    version: 3,
    dueOn: '2026-12-13',
    publishOn: '2026-12-15',
  });
}

function mountSchedule(routes: Record<string, Route>) {
  const scripted = scriptedRuntime(routes, {
    migrated: ['tasks', 'contacts', 'calendar'],
  });
  scripted.runtime.setCapabilities(['tasks', 'contacts', 'calendar']);
  const requests = instrument(scripted.runtime);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={scripted.runtime}>
        <AccessProvider
          config={API_ONLY}
          capabilities={['tasks', 'contacts', 'calendar']}
          migrated={['tasks', 'contacts', 'calendar']}
        >
          <AchillesProvider dataSource={emptyDataSource(ME)}>
            <TooltipProvider>
              <ServerScheduleTime item={makeItem()} />
              <Probe />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>,
  );
  return { ...view, scripted, requests, queryClient };
}

function blockView(overrides: Record<string, unknown> = {}) {
  return {
    id: 'block-1',
    itemId: ITEM_ID,
    eventId: 'ev-created',
    status: 'active',
    title: 'Focus: Checkout visual regression',
    startsAt: '2026-12-13T02:00:00.000Z',
    endsAt: '2026-12-13T02:30:00.000Z',
    timeZone: 'Asia/Jakarta',
    cancelledAt: null,
    version: 1,
    sourceEventVersion: 1,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

const LIST_PATH = `GET /v1/work-items/${ITEM_ID}/time-blocks`;
const CREATE_PATH = `POST /v1/work-items/${ITEM_ID}/time-blocks`;

// A date of the current year is written without its year, so these tests stay in December 2026.
beforeEach(() => {
  setSystemTime(new Date('2026-12-20T09:00:00.000Z'));
  resetAllStores();
  latestApp = null;
  window.history.replaceState(null, '', '/tasks');
});

afterEach(() => {
  setSystemTime();
  cleanup();
});

describe('Server Work Schedule time', () => {
  it('shows Work dates and time zone, confirms explicitly, warns about conflicts and opens the block in Calendar', async () => {
    const user = userEvent.setup();
    let blocks: Record<string, unknown>[] = [];
    let posts = 0;
    const { requests } = mountSchedule({
      [LIST_PATH]: () => ok({ data: blocks, nextCursor: null }),
      [CREATE_PATH]: () => {
        posts += 1;
        blocks = [blockView({})];
        return ok(blocks[0], 201);
      },
      [CONFLICT_WINDOW]: () =>
        ok({
          data: [
            {
              id: 'ev-conflict',
              title: 'Team standup',
              startAt: '2026-12-13T01:45:00.000Z',
              endAt: '2026-12-13T02:15:00.000Z',
              cancelledAt: null,
            },
          ],
          nextCursor: null,
        }),
    });

    expect(
      await screen.findByText(
        /The due date \(Dec 13\) and\s+publish date \(Dec 15\) stay the same\. Times\s+use Asia\/Jakarta\./,
      ),
    ).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Schedule time' }));
    const dialog = await screen.findByRole('dialog', { name: 'Schedule time' });
    expect(dialog.textContent).toContain('Dec 13');
    expect(dialog.textContent).toContain('Dec 15');
    expect(dialog.textContent).toContain('Asia/Jakarta, WIB (GMT+7)');
    expect(
      (within(dialog).getByLabelText('Calendar title') as HTMLInputElement).value,
    ).toBe('Focus: Checkout visual regression');
    expect(await within(dialog).findByText(/Conflicts with Team standup/)).toBeTruthy();
    expect(posts).toBe(0);

    await user.click(
      within(dialog).getByRole('button', { name: 'Confirm and save to Calendar' }),
    );
    await waitFor(() => expect(posts).toBe(1));
    expect(await screen.findByText('Focus: Checkout visual regression')).toBeTruthy();
    expect(screen.getByText(/Saved to Calendar/)).toBeTruthy();

    const post = requests.find((request) => request.method === 'POST');
    expect(post?.path).toBe(`/v1/work-items/${ITEM_ID}/time-blocks`);
    expect(post?.headers?.['Idempotency-Key']).toBeTruthy();
    expect(post?.body).toEqual({
      expectedVersion: 3,
      startsAt: '2026-12-13T02:00:00.000Z',
      endsAt: '2026-12-13T02:30:00.000Z',
      timeZone: 'Asia/Jakarta',
      title: 'Focus: Checkout visual regression',
    });
    expect(
      screen.getByText(/2026-12-13 · 09:00 · Asia\/Jakarta · Private Calendar block/),
    ).toBeTruthy();

    await user.click(
      screen.getByRole('button', {
        name: 'Open Focus: Checkout visual regression in Calendar',
      }),
    );
    expect(latestApp?.activeModule).toBe('calendar');
    expect(useCalendarUiStore.getState().focusEvent).toEqual({
      id: 'ev-created',
      parentId: null,
    });
  }, 20000);

  it('validates the form and retries an error with the same Idempotency-Key and body', async () => {
    const user = userEvent.setup();
    let attempts = 0;
    let blocks: Record<string, unknown>[] = [];
    const { requests } = mountSchedule({
      [LIST_PATH]: () => ok({ data: blocks, nextCursor: null }),
      [CREATE_PATH]: () => {
        attempts += 1;
        if (attempts === 1) {
          return envelope(503, 'unavailable', {
            message: 'Calendar is temporarily unavailable.',
          });
        }
        blocks = [blockView({})];
        return ok(blocks[0], 201);
      },
      [CONFLICT_WINDOW]: () => ok({ data: [], nextCursor: null }),
    });

    await user.click(await screen.findByRole('button', { name: 'Schedule time' }));
    const dialog = await screen.findByRole('dialog', { name: 'Schedule time' });
    const duration = within(dialog).getByLabelText('Duration (minutes)');
    fireEvent.change(duration, { target: { value: '0' } });
    await user.click(
      within(dialog).getByRole('button', { name: 'Confirm and save to Calendar' }),
    );
    expect(within(dialog).getByRole('alert').textContent).toContain(
      'Duration must be between 15 and 480 minutes.',
    );
    expect(attempts).toBe(0);

    fireEvent.change(duration, { target: { value: '45' } });
    await user.click(
      within(dialog).getByRole('button', { name: 'Confirm and save to Calendar' }),
    );
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'Calendar is temporarily unavailable.',
    );

    await user.click(
      within(dialog).getByRole('button', { name: 'Confirm and save to Calendar' }),
    );
    await waitFor(() => expect(attempts).toBe(2));
    const posts = requests.filter((request) => request.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[0]?.headers?.['Idempotency-Key']).toBeTruthy();
    expect(posts[1]?.headers?.['Idempotency-Key']).toBe(posts[0]?.headers?.['Idempotency-Key']);
    expect(posts[1]?.body).toEqual(posts[0]?.body);
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'Schedule time' })));
    expect(await screen.findByText('Focus: Checkout visual regression')).toBeTruthy();
  }, 20000);

  it('loads existing blocks from GET, marks cancelled and opens the event in Calendar', async () => {
    const user = userEvent.setup();
    mountSchedule({
      [LIST_PATH]: () =>
        ok({
          data: [
            blockView({
              id: 'block-existing',
              eventId: 'ev-existing',
              status: 'cancelled',
              title: 'Existing focus',
              startsAt: '2026-12-14T01:00:00.000Z',
              endsAt: '2026-12-14T01:30:00.000Z',
              timeZone: 'UTC',
              cancelledAt: '2026-12-13T10:00:00.000Z',
            }),
          ],
          nextCursor: null,
        }),
      [CREATE_PATH]: () => envelope(500, 'internal'),
    });

    expect(await screen.findByText('Existing focus')).toBeTruthy();
    expect(screen.getByText(/2026-12-14 · 01:00 · UTC · Cancelled/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Open Existing focus in Calendar' }));
    expect(latestApp?.activeModule).toBe('calendar');
    expect(useCalendarUiStore.getState().focusEvent).toEqual({
      id: 'ev-existing',
      parentId: null,
    });
  }, 20000);
});
