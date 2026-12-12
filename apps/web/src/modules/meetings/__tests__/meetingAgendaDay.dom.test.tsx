// The agenda search of a series meeting the caller reads through one occurrence is centred on today:
// the calendar zone's today, not the computer's.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import type { MeetingDetail } from '../../../api/clients/meetings';
import { createAppRuntime } from '../../../api/runtime';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { useMeetingAgendaDocId } from '../state/meetingAgenda';

const MIGRATED = ['calendar', 'calendar.settings'];
const eventToAts: string[] = [];

const meeting = {
  id: 'mtg-agenda',
  calendarEventId: 'evt-series-not-readable',
  createdAt: '2026-12-11T10:00:00.000Z',
} as unknown as MeetingDetail;

function useAgenda() {
  return useMeetingAgendaDocId(meeting);
}

function mountHook() {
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
    'GET /v1/contacts/directory': () => Response.json({ data: [], nextCursor: null }),
  };
  const fetch = async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const pathOnly = input.split('?')[0];
    if (pathOnly === '/v1/calendar/events') {
      eventToAts.push(new URL(input, 'http://agenda.test').searchParams.get('toAt') ?? '');
    }
    const handler = handlers[`${method} ${pathOnly}`];
    return handler
      ? handler()
      : Response.json({ error: { code: 'not_found', message: 'm', requestId: 'r1' } }, { status: 404 });
  };
  const runtime = createAppRuntime(API_ONLY, null, { fetch, migrated: MIGRATED });
  runtime.setCapabilities(MIGRATED);

  return renderHook(() => useAgenda(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={MIGRATED} migrated={MIGRATED}>
            {children}
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    ),
  });
}

beforeEach(() => {
  eventToAts.length = 0;
  useCalendarUiStore.setState({
    selectedDate: '',
    viewMode: 'week',
    primaryTimezone: 'PST (GMT-8)',
    secondaryTimezone: 'none',
  });
});

afterEach(() => {
  cleanup();
  setSystemTime();
});

/** Clamps the minute interval to 20 ms so a mocked clock jump reaches the hook. */
function clampMinuteInterval() {
  const realSetInterval = window.setInterval.bind(window);
  window.setInterval = ((fn: () => void, ms: number) =>
    realSetInterval(fn, ms === 60_000 ? 20 : ms)) as typeof window.setInterval;
  return () => {
    window.setInterval = realSetInterval;
  };
}

describe('the meeting agenda search window', () => {
  it('is centred on the calendar zone day, not the computer day', async () => {
    // 2026-12-12T01:30Z is Saturday in UTC, still Friday 17:30 in Los Angeles: the window ends
    // 46 days after the zone's today, on 26 January, whose midnight is 08:00Z.
    setSystemTime(new Date('2026-12-12T01:30:00.000Z'));
    mountHook();

    await waitFor(() => expect(eventToAts.length).toBeGreaterThan(0));
    expect(eventToAts).toContain('2027-01-26T08:00:00.000Z');
    expect(eventToAts).not.toContain('2027-01-27T08:00:00.000Z');
  });

  it('rolls the window over at the zone midnight without a remount', async () => {
    const restore = clampMinuteInterval();
    try {
      // 07:55Z is 23:55 on 11 Dec in Los Angeles; at 08:05Z the zone day is the 12th.
      setSystemTime(new Date('2026-12-12T07:55:00.000Z'));
      mountHook();
      await waitFor(() => expect(eventToAts).toContain('2027-01-26T08:00:00.000Z'));

      setSystemTime(new Date('2026-12-12T08:05:00.000Z'));
      await waitFor(() => expect(eventToAts).toContain('2027-01-27T08:00:00.000Z'), { timeout: 4000 });
    } finally {
      restore();
    }
  });
});
