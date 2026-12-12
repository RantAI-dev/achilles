// The store's current-week window is anchored on the calendar zone's day, not the computer's:
// at 01:30Z on the 12th the Los Angeles today is still the 11th, so the window starts there.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import { AccessProvider } from '../../api/AccessProvider';
import { createAppRuntime } from '../../api/runtime';
import { RuntimeProvider } from '../../api/RuntimeProvider';
import { API_ONLY, tick } from '../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../demo/seedDataSource';
import { AchillesProvider } from '../AchillesContext';
import { resetAllStores } from '../resetRegistry';
import { useCalendarUiStore } from '../calendarUiStore';

const MIGRATED = ['calendar', 'calendar.settings'];
const eventFromAts: string[] = [];

function mountProvider() {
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
      eventFromAts.push(new URL(input, 'http://store.test').searchParams.get('fromAt') ?? '');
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
          <AchillesProvider dataSource={seedWorkspaceDataSource}>{null}</AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  eventFromAts.length = 0;
  useCalendarUiStore.setState({ primaryTimezone: 'PST (GMT-8)' });
});

afterEach(async () => {
  cleanup();
  setSystemTime();
  resetAllStores();
  await tick(10);
});

describe('the current week window', () => {
  it('starts the day before the calendar zone today, not the computer day', async () => {
    // 2026-12-12T01:30Z is Saturday in UTC, still Friday 17:30 in Los Angeles.
    setSystemTime(new Date('2026-12-12T01:30:00.000Z'));
    mountProvider();
    await act(async () => {
      await tick(50);
    });
    // The provider pins its persisted zone while mounting, so the zone is set after it settles.
    act(() => useCalendarUiStore.setState({ primaryTimezone: 'PST (GMT-8)' }));
    await act(async () => {
      await tick(50);
    });

    expect(eventFromAts).toContain('2026-12-10T08:00:00.000Z');
    expect(eventFromAts).not.toContain('2026-12-11T08:00:00.000Z');
  });
});
