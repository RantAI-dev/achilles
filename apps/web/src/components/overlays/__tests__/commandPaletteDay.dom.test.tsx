// The command palette's calendar search reaches the same days the Calendar shows: its query window
// is anchored on the calendar zone's day, not the computer's.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { createAppRuntime } from '../../../api/runtime';
import { demoRuntime as builtInDemoRuntime } from '../../../api/demoRuntime';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY, tick } from '../../../auth/__tests__/fakeServer';
import type { ApiConfig } from '../../../api/config';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { TooltipProvider } from '../../ui/tooltip';
import { CommandPalette } from '../CommandPalette';

const MIGRATED = ['search', 'calendar', 'calendar.settings'];
const calls: string[] = [];

function OpenSearch() {
  const { setSearchOpen } = useAchilles();
  useEffect(() => {
    setSearchOpen(true);
  }, [setSearchOpen]);
  return <CommandPalette />;
}

function mount() {
  const handlers: Record<string, () => Response> = {
    'GET /v1/calendar/settings': () =>
      Response.json({
        defaultTimeZone: 'UTC',
        weekStartsOn: 'monday',
        workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' },
        updatedAt: '2026-12-01T00:00:00.000Z',
      }),
    'GET /v1/calendar/holidays': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/calendar/events': () => {
      calls.push('events');
      return Response.json({ data: [], nextCursor: null });
    },
  };
  const fetch = async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const pathOnly = input.split('?')[0];
    if (pathOnly === '/v1/calendar/events') {
      calls.push(new URL(input, 'http://palette.test').searchParams.get('fromAt') ?? '');
    }
    const handler = handlers[`${method} ${pathOnly}`];
    return handler
      ? handler()
      : Response.json({ error: { code: 'not_found', message: 'm', requestId: 'r1' } }, { status: 404 });
  };
  const runtime = createAppRuntime(API_ONLY, null, { fetch, migrated: MIGRATED });
  runtime.setCapabilities(MIGRATED);
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={MIGRATED} migrated={MIGRATED}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <OpenSearch />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

function eventFromAts(): string[] {
  return calls.filter((c) => c.startsWith('2026-'));
}

beforeEach(() => {
  calls.length = 0;
  useCalendarUiStore.setState({
    selectedDate: '',
    viewMode: 'week',
    primaryTimezone: 'PST (GMT-8)',
    secondaryTimezone: 'none',
  });
});

afterEach(async () => {
  cleanup();
  setSystemTime();
  resetAllStores();
  await tick(10);
});

describe('the command palette calendar window', () => {
  it('anchors its search window on the calendar zone day, not the computer day', async () => {
    // 2026-12-12T01:30Z is Saturday in UTC, still Friday 17:30 in Los Angeles.
    setSystemTime(new Date('2026-12-12T01:30:00.000Z'));
    mount();
    await act(async () => {
      await tick(50);
    });
    // The provider pins its persisted zone while mounting, so the zone is set after it settles.
    act(() => useCalendarUiStore.setState({ primaryTimezone: 'PST (GMT-8)' }));
    await act(async () => {
      await tick(50);
    });
    expect(eventFromAts()).toContain('2026-12-04T08:00:00.000Z');
    expect(eventFromAts()).not.toContain('2026-12-05T00:00:00.000Z');
  });

  it('rolls its search window over at the zone midnight while open', async () => {
    // The shim wraps the interval's creation, so the mounted tick runs at 20 ms in the test.
    const realSetInterval = window.setInterval.bind(window);
    window.setInterval = ((fn: () => void, ms: number) =>
      realSetInterval(fn, ms === 60_000 ? 20 : ms)) as typeof window.setInterval;
    try {
      // 07:55Z is 23:55 on 11 Dec in Los Angeles; at 08:05Z the zone day is the 12th.
      setSystemTime(new Date('2026-12-12T07:55:00.000Z'));
      mount();
      await act(async () => {
        await tick(50);
      });
      act(() => useCalendarUiStore.setState({ primaryTimezone: 'PST (GMT-8)' }));
      await waitFor(() => expect(eventFromAts()).toContain('2026-12-04T08:00:00.000Z'));

      setSystemTime(new Date('2026-12-12T08:05:00.000Z'));
      await waitFor(() => expect(eventFromAts()).toContain('2026-12-05T08:00:00.000Z'), { timeout: 4000 });
    } finally {
      window.setInterval = realSetInterval;
    }
  });

  it('formats task due dates on the calendar zone day in server mode and keeps the demo day in demo mode', async () => {
    setSystemTime(new Date('2027-03-15T01:30:00.000Z'));
    const customDataSource = {
      ...seedWorkspaceDataSource,
      loadInitialSnapshot: () => {
        const snap = seedWorkspaceDataSource.loadInitialSnapshot();
        const owner = snap.users[0]!;
        return {
          ...snap,
          tasks: [
            {
              ...snap.tasks[0]!,
              id: 'tsk-zone-today',
              key: 'Q4L-901',
              title: 'Zone Today Palette Task',
              projectId: undefined,
              status: 'in_progress' as const,
              completed: false,
              assigneeId: owner.id,
              reporterId: owner.id,
              sourceLabel: 'Tasks',
              dueDate: '2027-03-14',
            },
            {
              ...snap.tasks[0]!,
              id: 'tsk-demo-today',
              key: 'Q4L-902',
              title: 'Demo Today Palette Task',
              projectId: undefined,
              status: 'in_progress' as const,
              completed: false,
              assigneeId: owner.id,
              reporterId: owner.id,
              sourceLabel: 'Tasks',
              dueDate: '2026-12-01',
            },
          ],
        };
      },
    };

    const apiMigrated = ['search', 'tasks', 'calendar', 'calendar.settings'];
    const apiRuntime = createAppRuntime(API_ONLY, null, {
      fetch: async (input: string) => {
        const pathOnly = input.split('?')[0];
        if (pathOnly === '/v1/calendar/settings') {
          return Response.json({
            defaultTimeZone: 'UTC',
            weekStartsOn: 'monday',
            workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' },
            updatedAt: '2026-12-01T00:00:00.000Z',
          });
        }
        return Response.json({ data: [], nextCursor: null });
      },
      migrated: apiMigrated,
    });
    apiRuntime.setCapabilities(apiMigrated);
    const apiView = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RuntimeProvider runtime={apiRuntime}>
          <AccessProvider config={API_ONLY} capabilities={apiMigrated} migrated={apiMigrated}>
            <AchillesProvider dataSource={customDataSource}>
              <TooltipProvider>
                <OpenSearch />
              </TooltipProvider>
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      await tick(50);
    });
    act(() => useCalendarUiStore.setState({ primaryTimezone: 'PST (GMT-8)' }));
    expect(await screen.findByText('Tasks · Today')).toBeTruthy();
    expect(await screen.findByText('Tasks · Overdue · 103d')).toBeTruthy();
    apiView.unmount();
    resetAllStores();

    const demoConfig: ApiConfig = { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' };
    const demoRuntime = createAppRuntime(demoConfig, builtInDemoRuntime, {
      migrated: [],
    });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RuntimeProvider runtime={demoRuntime}>
          <AccessProvider config={demoConfig} capabilities={[]} migrated={[]}>
            <AchillesProvider dataSource={customDataSource}>
              <TooltipProvider>
                <OpenSearch />
              </TooltipProvider>
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    expect(await screen.findByText('Tasks · Today')).toBeTruthy();
    expect(await screen.findByText('Tasks · Mar 14, 2027')).toBeTruthy();
  });
});
