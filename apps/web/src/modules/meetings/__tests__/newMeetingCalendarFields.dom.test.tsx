// The meeting date picker cannot start before the calendar zone's today: a day before it renders
// disabled, the zone's today itself is open. With the computer already on its next day, the zone's
// today must still be pickable.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { createAppRuntime } from '../../../api/runtime';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { resetAllStores } from '../../../store/resetRegistry';
import { NewMeetingCalendarFields } from '../NewMeetingCalendarFields';

const MIGRATED = ['calendar', 'calendar.settings'];

function mountFields() {
  const handlers: Record<string, () => Response> = {
    'GET /v1/calendar/settings': () =>
      Response.json({
        defaultTimeZone: 'UTC',
        weekStartsOn: 'monday',
        workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' },
        updatedAt: '2026-12-01T00:00:00.000Z',
      }),
    'GET /v1/calendar/holidays': () => Response.json({ data: [], nextCursor: null }),
  };
  const fetch = async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const handler = handlers[`${method} ${input.split('?')[0]}`];
    return handler
      ? handler()
      : Response.json({ error: { code: 'not_found', message: 'm', requestId: 'r1' } }, { status: 404 });
  };
  const runtime = createAppRuntime(API_ONLY, null, { fetch, migrated: MIGRATED });
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={MIGRATED} migrated={MIGRATED}>
          <TooltipProvider>
            <NewMeetingCalendarFields
              isInstant={false}
              date="2026-12-11"
              onDateChange={() => {}}
              startHour="15"
              onStartHourChange={() => {}}
              addToCalendar
              onAddToCalendarChange={() => {}}
            />
          </TooltipProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

function dayCell(n: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find(
    (b) => b.textContent === n && b.className.includes('relative inline-flex')
  );
  if (!found) throw new Error(`no day cell ${n}`);
  return found as HTMLButtonElement;
}

beforeEach(() => {
  useCalendarUiStore.setState({
    selectedDate: '',
    viewMode: 'week',
    primaryTimezone: 'PST (GMT-8)',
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

describe('the meeting date picker minimum', () => {
  it('opens from the zone today: the day before is closed, the zone today is open', async () => {
    // 2026-12-12T01:30Z is Saturday in UTC, still Friday 17:30 in Los Angeles: the minimum is the
    // zone's 11 December, not the computer's 12th.
    setSystemTime(new Date('2026-12-12T01:30:00.000Z'));
    mountFields();
    const user = userEvent.setup();
    await user.click(await screen.findByLabelText('Meeting date'));

    expect(await screen.findByText('December 2026')).toBeTruthy();
    expect(dayCell('10').className).toContain('pointer-events-none');
    expect(dayCell('11').className).not.toContain('pointer-events-none');
    expect(dayCell('12').className).not.toContain('pointer-events-none');
  });

  it('moves the minimum over at the zone midnight while open', async () => {
    // The shim wraps the interval's creation, so the mounted tick runs at 20 ms in the test.
    const realSetInterval = window.setInterval.bind(window);
    window.setInterval = ((fn: () => void, ms: number) =>
      realSetInterval(fn, ms === 60_000 ? 20 : ms)) as typeof window.setInterval;
    try {
      // 07:55Z is 23:55 on 11 Dec in Los Angeles: the 11th is still open. At 08:05Z it closes.
      setSystemTime(new Date('2026-12-12T07:55:00.000Z'));
      mountFields();
      const user = userEvent.setup();
      await user.click(await screen.findByLabelText('Meeting date'));
      expect(await screen.findByText('December 2026')).toBeTruthy();
      expect(dayCell('11').className).not.toContain('pointer-events-none');

      setSystemTime(new Date('2026-12-12T08:05:00.000Z'));
      await waitFor(() => expect(dayCell('11').className).toContain('pointer-events-none'), { timeout: 4000 });
    } finally {
      window.setInterval = realSetInterval;
    }
  });
});
