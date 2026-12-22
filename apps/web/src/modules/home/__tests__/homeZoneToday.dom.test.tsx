// Home reads one "today" for the schedule rows, the Schedule rail and the header count: the day of
// the calendar's zone, not the computer's. With the computer at 2026-12-12T01:30Z (already Saturday
// in UTC and Jakarta) and the calendar pinned to Los Angeles, today is still Friday 11 December —
// so the summary names Friday, the 20:00Z event that evening lands in the rail, and an instant
// meeting that ran and ended 17:00–17:20 zone time stays in the count — and all three roll over
// when the zone day turns without user action.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import { createAppRuntime } from '../../../api/runtime';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY, envelope, tick } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import usersFixture from '../../../demo/fixtures/users.json';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { expectAbsent } from '../../../test/expectAbsent';
import { HomeModule } from '../HomeModule';

const ALEX_ID = usersFixture.find((u) => u.email === 'alex@rantai.test')!.id;
const START = '2026-12-11T20:00:00.000Z';
const END = '2026-12-11T21:00:00.000Z';
// An instant meeting that already ran and ended: 01:00–01:20Z is 17:00–17:20 in Los Angeles, so it
// ran on the zone's today (11 December) although its UTC date is the 12th.
const ENDED_MEETING = {
  id: 'mtg-ended-today',
  kind: 'instant',
  status: 'ended',
  title: 'Quick sync',
  hostId: ALEX_ID,
  calendarEventId: null,
  conversationId: null,
  isLobbyEnabled: false,
  isLocked: false,
  startedAt: '2026-12-12T01:00:00.000Z',
  endedAt: '2026-12-12T01:20:00.000Z',
  endReason: 'host_ended',
  createdAt: '2026-12-12T00:30:00.000Z',
  updatedAt: '2026-12-12T01:20:00.000Z',
};

function zoneEvent(): Record<string, unknown> {
  return {
    id: 'ev-zone',
    title: 'Zone sync',
    description: '',
    location: '',
    layer: 'personal',
    color: 'blue',
    isAllDay: false,
    startAt: START,
    endAt: END,
    startLocal: '2026-12-11T20:00:00',
    timeZone: 'UTC',
    durationMinutes: 60,
    startOn: null,
    endOn: null,
    organizerId: ALEX_ID,
    organizerDisplayName: 'Alex',
    roomId: null,
    teamId: null,
    attendees: [{ userId: ALEX_ID, displayName: 'Alex', rsvp: 'accepted' }],
    kind: 'event',
    showAs: 'busy',
    visibility: 'default',
    conference: null,
    agendaDocId: null,
    rrule: null,
    seriesId: null,
    recurrenceInstanceStart: null,
    reminderMinutes: null,
    cancelledAt: null,
    cancelledById: null,
    cancelledByDisplayName: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

function mountHome() {
  const row = zoneEvent();
  const handlers: Record<string, (req: { path: string; body: unknown }) => Response> = {
    'GET /v1/notifications': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/notifications/unread-count': () => Response.json({ unreadCount: 0 }),
    'GET /v1/notification-settings': () =>
      Response.json({ isDndEnabled: false, dndEndsAt: null, isDndActive: false }),
    'GET /v1/calendar/settings': () =>
      Response.json({
        defaultTimeZone: 'UTC',
        weekStartsOn: 'monday',
        workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' },
        updatedAt: '2026-12-01T00:00:00.000Z',
      }),
    'GET /v1/calendar/holidays': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/meetings': () => Response.json({ data: [ENDED_MEETING], nextCursor: null }),
    // The rail only shows what the query window asked for, so the fake list honours the window it got.
    'GET /v1/calendar/events': (req) => {
      const fromAt = new URL(req.path, 'http://demo.test').searchParams.get('fromAt') ?? '';
      const toAt = new URL(req.path, 'http://demo.test').searchParams.get('toAt') ?? '';
      const overlaps = row.startAt < toAt && row.endAt > fromAt;
      return Response.json({ data: overlaps ? [row] : [], nextCursor: null });
    },
  };
  const fetch = async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const handler = handlers[`${method} ${input.split('?')[0]}`];
    return handler
      ? handler({ path: input, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      : envelope(404, 'not_found');
  };
  const runtime = createAppRuntime(API_ONLY, null, {
    fetch,
    migrated: ['notifications', 'home', 'calendar', 'calendar.settings', 'meetings'],
  });
  runtime.setCapabilities(['notifications', 'home', 'calendar', 'calendar.settings', 'meetings']);
  return render(
    <RuntimeProvider runtime={runtime}>
      <AccessProvider
        config={API_ONLY}
        capabilities={['notifications', 'home', 'calendar', 'calendar.settings', 'meetings']}
        migrated={['notifications', 'home', 'calendar', 'calendar.settings', 'meetings']}
      >
        <AchillesProvider
          dataSource={{
            ...seedWorkspaceDataSource,
            id: `seed-${ALEX_ID}`,
            loadInitialSnapshot: () => ({ ...seedWorkspaceDataSource.loadInitialSnapshot(), defaultUserId: ALEX_ID }),
          }}
        >
          <TooltipProvider>
            <HomeModule />
          </TooltipProvider>
        </AchillesProvider>
      </AccessProvider>
    </RuntimeProvider>
  );
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
});

afterEach(async () => {
  cleanup();
  setSystemTime();
  resetAllStores();
  await tick(10);
});

describe('Home today in the calendar zone', () => {
  it('names the calendar day and shows its event, then rolls over at the zone midnight', async () => {
    // Clamp the minute interval of the hook to 20 ms so the mocked clock jump reaches the render.
    const realSetInterval = window.setInterval.bind(window);
    window.setInterval = ((fn: () => void, ms: number) =>
      realSetInterval(fn, ms === 60_000 ? 20 : ms)) as typeof window.setInterval;
    setSystemTime(new Date('2026-12-12T01:30:00.000Z'));
    try {
      mountHome();
      await screen.findByRole('heading', { level: 1, name: /^Good (morning|afternoon|evening), / });
      act(() => useCalendarUiStore.setState({ primaryTimezone: 'PST (GMT-8)' }));

      expect(await screen.findByText('Friday, 11 December')).toBeTruthy();
      expect(await screen.findByText('Zone sync')).toBeTruthy();
      // The count is one scheduled event plus the instant meeting that ran 17:00–17:20 zone time
      // today and has ended: it stays counted after it ended.
      expect(await screen.findByText('2 meetings today')).toBeTruthy();

      // The Los Angeles day turns at 08:00Z: the header, the rail and the count follow it without
      // user action, and the meeting that ran yesterday drops out of the count.
      setSystemTime(new Date('2026-12-12T08:05:00.000Z'));
      await waitFor(() => expect(screen.getByText('Saturday, 12 December')).toBeTruthy(), { timeout: 4000 });
      await waitFor(() => expectAbsent(screen.queryByText('Zone sync')), { timeout: 4000 });
      await waitFor(() => expect(screen.getByText('No meetings today')).toBeTruthy(), { timeout: 4000 });
    } finally {
      window.setInterval = realSetInterval;
    }
  });
});
