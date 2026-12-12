// The sidebar's mini calendar marks today on the calendar zone's day and follows midnight without
// user action, like the module it sits beside: the sidebar reads the tick-driven zone today, not a
// day computed once per render.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { createAppRuntime } from '../../../api/runtime';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import type { TimezoneId } from '../../../lib/schedule';
import { resetAllStores } from '../../../store/resetRegistry';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { TooltipProvider } from '../../ui/tooltip';
import { ContextSidebar } from '../ContextSidebar';

const MIGRATED = ['calendar', 'calendar.settings'];

function mountSidebar(primaryTimezone: TimezoneId = 'UTC (GMT+0)') {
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
    return handler
      ? handler()
      : Response.json({ error: { code: 'not_found', message: 'm', requestId: 'r1' } }, { status: 404 });
  };
  const runtime = createAppRuntime({ mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' }, null, {
    fetch,
    migrated: MIGRATED,
  });

  function OpenOnCalendar() {
    const { setActiveModule } = useAchilles();
    useEffect(() => {
      setActiveModule('calendar');
    }, [setActiveModule]);
    return null;
  }

  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={MIGRATED} migrated={MIGRATED}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <OpenOnCalendar />
              <ContextSidebar />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  // The provider resets the zone to the stored preference on mount, so it is set after.
  act(() => useCalendarUiStore.setState({ primaryTimezone }));
  return view;
}

function dayCell(n: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find(
    (b) => b.textContent === n && b.className.includes('w-7')
  );
  if (!found) throw new Error(`no day cell ${n}`);
  return found as HTMLButtonElement;
}

beforeEach(() => {
  useCalendarUiStore.setState({
    selectedDate: '',
    viewMode: 'week',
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
  setSystemTime();
  resetAllStores();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('the sidebar mini calendar day', () => {
  it('follows the zone midnight without user action', async () => {
    // The shim wraps the interval's creation, so the mounted tick runs at 20 ms in the test.
    const realSetInterval = window.setInterval.bind(window);
    window.setInterval = ((fn: () => void, ms: number) =>
      realSetInterval(fn, ms === 60_000 ? 20 : ms)) as typeof window.setInterval;
    setSystemTime(new Date('2026-12-11T23:59:30.000Z'));
    try {
      mountSidebar();
      expect(await screen.findByText('December 2026')).toBeTruthy();
      expect(dayCell('11').className).toContain('var(--cal-today)');

      setSystemTime(new Date('2026-12-12T00:00:30.000Z'));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 300));
      });
      expect(dayCell('12').className).toContain('var(--cal-today)');
      expect(dayCell('11').className).not.toContain('var(--cal-today)');
    } finally {
      window.setInterval = realSetInterval;
    }
  });

  it('marks the zone day when the browser is on another day', async () => {
    // The 12th in Jakarta, still the 11th in UTC, where CI runs.
    setSystemTime(new Date('2026-12-11T18:00:00.000Z'));
    mountSidebar('WIB (GMT+7)');
    expect(await screen.findByText('December 2026')).toBeTruthy();
    expect(dayCell('12').className).toContain('var(--cal-today)');
    expect(dayCell('11').className).not.toContain('var(--cal-today)');
  });

  it('keeps rendering when a day is picked and cleared again', async () => {
    setSystemTime(new Date('2026-12-11T12:00:00.000Z'));
    mountSidebar();
    expect(await screen.findByText('December 2026')).toBeTruthy();
    expect(dayCell('15').className).not.toContain('font-semibold');

    act(() => useCalendarUiStore.setState({ selectedDate: '2026-12-15' }));
    expect(dayCell('15').className).toContain('bg-accent text-foreground font-semibold');

    act(() => useCalendarUiStore.setState({ selectedDate: '' }));
    expect(await screen.findByText('December 2026')).toBeTruthy();
    expect(dayCell('11').className).toContain('var(--cal-today)');
  });
});
