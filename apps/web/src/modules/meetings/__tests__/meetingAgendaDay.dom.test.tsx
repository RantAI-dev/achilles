// A meeting's agenda search window is anchored on the calendar zone's day: it reaches thirty days
// past the zone's today, not the computer's.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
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
  calendarEventId: null,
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
  setSystemTime();
});

describe('the meeting agenda search window', () => {
  it('reaches thirty days past the calendar zone day, not the computer day', async () => {
    // 2026-12-12T01:30Z is Saturday in UTC, still Friday 17:30 in Los Angeles: today+30 in the
    // zone is 10 January, whose midnight is 08:00Z.
    setSystemTime(new Date('2026-12-12T01:30:00.000Z'));
    mountHook();

    await waitFor(() => expect(eventToAts.length).toBeGreaterThan(0));
    expect(eventToAts).toContain('2027-01-10T08:00:00.000Z');
    expect(eventToAts).not.toContain('2027-01-11T08:00:00.000Z');
  });
});
