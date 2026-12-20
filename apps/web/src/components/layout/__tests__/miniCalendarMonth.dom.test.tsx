import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { createAppRuntime } from '../../../api/runtime';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { TooltipProvider } from '../../ui/tooltip';
import { ContextSidebar } from '../ContextSidebar';

const MIGRATED = ['calendar', 'calendar.settings'];

function useScriptedCalendarRuntime() {
  const handlers: Record<string, () => Response> = {
    'GET /v1/calendar/settings': () =>
      Response.json({
        defaultTimeZone: 'UTC',
        weekStartsOn: 'monday',
        workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' },
        updatedAt: '2026-12-01T00:00:00.000Z',
      }),
    'GET /v1/calendar/holidays': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/calendar/events': () => Response.json({ data: [], nextCursor: null }),
  };
  const fetch = async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const pathOnly = input.split('?')[0];
    const handler = handlers[`${method} ${pathOnly}`];
    return handler ? handler() : Response.json({ error: { code: 'not_found', message: 'm', requestId: 'r1' } }, { status: 404 });
  };
  return createAppRuntime({ mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' }, null, {
    fetch,
    migrated: MIGRATED,
  });
}

function CalendarModuleInit() {
  const { setActiveModule } = useAchilles();
  useEffect(() => {
    setActiveModule('calendar');
  }, [setActiveModule]);
  return null;
}

function mountSidebar() {
  const runtime = useScriptedCalendarRuntime();
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={MIGRATED} migrated={MIGRATED}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <CalendarModuleInit />
              <ContextSidebar />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  useCalendarUiStore.setState({
    selectedDate: '2026-12-08',
    viewMode: 'week',
    primaryTimezone: 'UTC (GMT+0)',
    secondaryTimezone: 'none',
    layers: { personal: true, team: true, rooms: true },
    showNonWorkingDays: false,
    createEventModalOpen: false,
    createEventPrefill: null,
    focusEvent: null,
    viewedUserId: null,
  });
});

afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('ContextSidebar mini calendar month', () => {
  it('keeps the browsed month until the view mode changes, then shows the selected date month', async () => {
    mountSidebar();
    const user = userEvent.setup();

    expect(await screen.findByText('December 2026')).toBeTruthy();

    // Browse the mini calendar to November while staying in Week view.
    await user.click(screen.getByRole('button', { name: 'Go to the Previous Month' }));
    expect(await screen.findByText('November 2026')).toBeTruthy();

    // Switching the view mode re-syncs the mini calendar to the selected date's month.
    act(() => useCalendarUiStore.getState().setViewMode('month'));
    expect(await screen.findByText('December 2026')).toBeTruthy();
    expectAbsent(screen.queryByText('November 2026'));
  });
});

describe('ContextSidebar working hours', () => {
  it('closes the popover when browser Back leaves the calendar', async () => {
    mountSidebar();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Working hours: .* Change$/ }));
    expect(await screen.findByRole('dialog', { name: 'Your working hours' })).toBeTruthy();
    act(() => {
      window.history.replaceState(null, '', '/home');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Your working hours' }) === null).toBe(true));
  });
});
