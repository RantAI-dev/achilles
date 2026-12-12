import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { API_ONLY, envelope, ME, tick } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { getTodayIso, getWeekDates, getWeekday } from '../../../lib/schedule';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { CalendarModule } from '../CalendarModule';

const AT = '2026-12-01T00:00:00.000Z';
const GRACE_ID = '0193b2c4-0000-7000-8000-0000000000a1';
const HIDDEN_ID = '0193b2c4-0000-7000-8000-0000000000a2';
const TEAM_ID = '0193b2c4-0000-7000-8000-000000000101';
const ROOM_ID = '0193b2c4-0000-7000-8000-000000000201';

const MIGRATED = ['calendar', 'calendar.settings', 'contacts', 'teams', 'chat'];

type Handler = (req: { method: string; path: string; body: any }) => Response | Promise<Response>;

/** First working day Smart Schedule considers, mirroring the module's ordering. */
function firstCandidateDay(): string {
  const todayIso = getTodayIso();
  const days = getWeekDates('2026-12-07', 1).filter((iso) =>
    [1, 2, 3, 4, 5].includes(getWeekday(iso))
  );
  return [...days.filter((iso) => iso >= todayIso), ...days.filter((iso) => iso < todayIso)][0];
}

function setupSmartSchedule(opts: {
  role?: 'owner' | 'member' | 'guest';
  handlers: Record<string, Handler>;
}) {
  const calls: { method: string; path: string; body: any }[] = [];
  const me = {
    ...ME,
    organization: { ...ME.organization, role: opts.role ?? 'owner' },
    capabilities: ['calendar', 'calendar.settings', 'calendar.events', 'contacts', 'teams', 'chat'],
  };

  const defaultHandlers: Record<string, Handler> = {
    'GET /v1/auth/me': () => Response.json(me),
    'GET /v1/calendar/settings': () =>
      Response.json({
        defaultTimeZone: 'UTC',
        weekStartsOn: 'monday',
        workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' },
        updatedAt: AT,
      }),
    'GET /v1/calendar/holidays': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/calendar/rooms': () =>
      Response.json({
        data: [
          {
            id: ROOM_ID,
            name: 'Boardroom',
            capacity: 8,
            floor: '3F',
            equipment: ['TV', 'Whiteboard'],
            color: 'amber',
            isApprovalRequired: false,
            notes: '',
            archivedAt: null,
            createdAt: AT,
            updatedAt: AT,
          },
        ],
        nextCursor: null,
      }),
    'GET /v1/teams': () =>
      Response.json({
        data: [
          {
            id: TEAM_ID,
            handle: 'core',
            name: 'Core Platform',
            description: '',
            leadId: ME.user.id,
            autoSpace: false,
            defaultSpaceId: null,
            memberCount: 3,
            createdAt: AT,
            updatedAt: AT,
          },
        ],
        nextCursor: null,
      }),
    'GET /v1/contacts/directory': () =>
      Response.json({
        data: [
          { id: ME.user.id, displayName: ME.user.displayName, email: ME.user.email, role: 'owner', managerId: null, teamIds: [TEAM_ID] },
          { id: GRACE_ID, displayName: 'Grace Hopper', email: 'grace@test', role: 'member', managerId: null, teamIds: [TEAM_ID] },
          { id: HIDDEN_ID, displayName: 'Hidden User', email: 'hidden@test', role: 'member', managerId: null, teamIds: [TEAM_ID] },
        ],
        nextCursor: null,
      }),
    [`GET /v1/teams/${TEAM_ID}/members`]: () =>
      Response.json({
        data: [
          { userId: ME.user.id, displayName: ME.user.displayName, role: 'lead', joinedAt: AT },
          { userId: GRACE_ID, displayName: 'Grace Hopper', role: 'member', joinedAt: AT },
          { userId: HIDDEN_ID, displayName: 'Hidden User', role: 'member', joinedAt: AT },
        ],
        nextCursor: null,
      }),
    'GET /v1/calendar/events': () => Response.json({ data: [], nextCursor: null }),
    'POST /v1/calendar/free-busy': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/calendar/rooms/timeline': () => Response.json({ data: [], nextCursor: null }),
    'POST /v1/calendar/events': () =>
      Response.json({
        id: 'ev-smart',
        title: 'Copilot Smart Slot',
        description: '',
        location: 'Boardroom (3F)',
        layer: 'team',
        color: 'sky',
        isAllDay: false,
        startAt: '2026-12-07T15:00:00.000Z',
        endAt: '2026-12-07T16:00:00.000Z',
        startLocal: '2026-12-07T15:00:00',
        timeZone: 'UTC',
        durationMinutes: 60,
        startOn: null,
        endOn: null,
        organizerId: ME.user.id,
        organizerDisplayName: ME.user.displayName,
        roomId: ROOM_ID,
        teamId: TEAM_ID,
        attendees: [{ userId: ME.user.id, displayName: ME.user.displayName, rsvp: 'accepted' }],
        kind: 'event',
        showAs: 'busy',
        visibility: 'default',
        conference: null,
        agendaDocId: null,
        cancelledAt: null,
        createdAt: AT,
        updatedAt: AT,
      }),
  };

  const merged = { ...defaultHandlers, ...opts.handlers };

  const fetch = async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const pathOnly = input.split('?')[0];
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: input, body });
    const handler = merged[`${method} ${pathOnly}`];
    return handler ? handler({ method, path: input, body }) : envelope(404, 'not_found');
  };

  const runtime = createAppRuntime(API_ONLY, null, { fetch, migrated: MIGRATED });
  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/calendar', search: '' }}>
        <TooltipProvider>
          <CalendarModule />
          <Toaster />
        </TooltipProvider>
      </SessionGate>
    </QueryClientProvider>
  );

  const creates = () =>
    calls.filter((c) => c.method === 'POST' && c.path === '/v1/calendar/events');

  return { calls, creates, unmount: view.unmount };
}

// AchillesProvider loads the saved calendar preferences when it mounts, after beforeEach ran.
async function smartScheduleButtonInUtc() {
  const button = await screen.findByRole('button', { name: /Smart Schedule/i });
  act(() => useCalendarUiStore.setState({ primaryTimezone: 'UTC (GMT+0)' }));
  return button;
}

beforeEach(() => {
  useCalendarUiStore.setState({
    selectedDate: '2026-12-07',
    viewMode: 'week',
    primaryTimezone: 'UTC (GMT+0)',
    secondaryTimezone: 'none',
    layers: { personal: true, team: true, rooms: true },
    showNonWorkingDays: false,
    createEventModalOpen: false,
    createEventPrefill: null,
  });
});

afterEach(async () => {
  cleanup();
  setSystemTime();
  await tick(10);
});

describe('Smart Schedule free/busy and room timeline', () => {
  it('skips a room held by someone else at 14:00 on the first candidate day', async () => {
    const firstDay = firstCandidateDay();
    const { creates } = setupSmartSchedule({
      handlers: {
        'GET /v1/calendar/rooms/timeline': () =>
          Response.json({
            data: [
              {
                roomId: ROOM_ID,
                eventId: null,
                title: null,
                bookedById: GRACE_ID,
                bookedByDisplayName: 'Grace Hopper',
                startAt: `${firstDay}T14:00:00.000Z`,
                endAt: `${firstDay}T15:00:00.000Z`,
              },
            ],
            nextCursor: null,
          }),
      },
    });

    const user = userEvent.setup();
    await user.click(await smartScheduleButtonInUtc());

    await waitFor(() => expect(creates()).toHaveLength(1));
    const body = creates()[0].body;
    expect(body.roomId).toBe(ROOM_ID);
    expect(body.startLocal).toBe(`${firstDay}T15:00:00`);
    expect(creates().some((c) => c.body.startLocal === `${firstDay}T14:00:00`)).toBe(false);
  });

  it('moves the slot when a chosen attendee is busy at 14:00', async () => {
    const firstDay = firstCandidateDay();
    const { creates } = setupSmartSchedule({
      handlers: {
        'POST /v1/calendar/free-busy': (req) =>
          Response.json({
            data: (req.body.userIds as string[]).map((userId) => ({
              userId,
              visibility: 'free_busy',
              busy:
                userId === GRACE_ID
                  ? [
                      {
                        startAt: `${firstDay}T14:00:00.000Z`,
                        endAt: `${firstDay}T15:00:00.000Z`,
                        showAs: 'busy',
                        ownerId: GRACE_ID,
                        ownerDisplayName: 'Grace Hopper',
                      },
                    ]
                  : [],
            })),
            nextCursor: null,
          }),
      },
    });

    const user = userEvent.setup();
    await user.click(await smartScheduleButtonInUtc());

    await waitFor(() => expect(creates()).toHaveLength(1));
    expect(creates()[0].body.startLocal).toBe(`${firstDay}T15:00:00`);
    expect(creates()[0].body.roomId).toBe(ROOM_ID);
  });

  it('reads free/busy and the room timeline for the whole week in day view', async () => {
    useCalendarUiStore.setState({ viewMode: 'day', selectedDate: '2026-12-07' });
    const { calls, creates } = setupSmartSchedule({ handlers: {} });

    const user = userEvent.setup();
    await user.click(await smartScheduleButtonInUtc());

    await waitFor(() => expect(creates()).toHaveLength(1));
    // The day view reads its own narrow window; only Smart Schedule asks for the whole week.
    const coversWeek = (fromAt: string | null, toAt: string | null) =>
      !!fromAt && !!toAt && fromAt <= '2026-12-07T00:00:00.000Z' && toAt >= '2026-12-12T00:00:00.000Z';
    const freeBusyCalls = calls.filter((c) => c.method === 'POST' && c.path === '/v1/calendar/free-busy');
    expect(freeBusyCalls.some((c) => coversWeek(c.body.fromAt, c.body.toAt))).toBe(true);
    const timelineCalls = calls
      .filter((c) => c.path.startsWith('/v1/calendar/rooms/timeline'))
      .map((c) => new URL(c.path, 'http://x').searchParams);
    expect(timelineCalls.some((q) => coversWeek(q.get('fromAt'), q.get('toAt')))).toBe(true);
  });

  it('says Smart Schedule failed when free/busy cannot be read', async () => {
    const { creates } = setupSmartSchedule({
      handlers: { 'POST /v1/calendar/free-busy': () => envelope(500, 'internal') },
    });

    const user = userEvent.setup();
    await user.click(await smartScheduleButtonInUtc());

    expect(await screen.findByText('Smart Schedule failed', {}, { timeout: 4000 })).toBeTruthy();
    expect(creates()).toHaveLength(0);
  });

  it('falls back to a roomless slot when every slot has no free room', async () => {
    const firstDay = firstCandidateDay();
    const blockers = getWeekDates('2026-12-07', 1).flatMap((iso) =>
      [9, 10, 11, 12, 13, 14, 15, 16, 17].map((h) => ({
        roomId: ROOM_ID,
        eventId: null,
        title: null,
        bookedById: GRACE_ID,
        bookedByDisplayName: 'Grace Hopper',
        startAt: `${iso}T${String(h).padStart(2, '0')}:00:00.000Z`,
        endAt: `${iso}T${String(h + 1).padStart(2, '0')}:00:00.000Z`,
      }))
    );
    const { creates } = setupSmartSchedule({
      handlers: {
        'GET /v1/calendar/rooms/timeline': () =>
          Response.json({ data: blockers, nextCursor: null }),
      },
    });

    const user = userEvent.setup();
    await user.click(await smartScheduleButtonInUtc());

    await waitFor(() => expect(creates()).toHaveLength(1));
    expect(creates()[0].body.roomId).toBeNull();
    expect(creates()[0].body.startLocal).toBe(`${firstDay}T14:00:00`);
  });

  it('does not treat a cancelled caller event as busy at 14:00', async () => {
    const firstDay = firstCandidateDay();
    const { creates } = setupSmartSchedule({
      handlers: {
        'GET /v1/calendar/events': () =>
          Response.json({
            data: [
              {
                id: 'ev-cancelled',
                title: 'Cancelled Sync',
                description: '',
                location: '',
                layer: 'personal',
                color: 'blue',
                isAllDay: false,
                startAt: `${firstDay}T14:00:00.000Z`,
                endAt: `${firstDay}T15:00:00.000Z`,
                startLocal: `${firstDay}T14:00:00`,
                timeZone: 'UTC',
                durationMinutes: 60,
                startOn: null,
                endOn: null,
                organizerId: ME.user.id,
                organizerDisplayName: ME.user.displayName,
                roomId: null,
                teamId: null,
                attendees: [{ userId: ME.user.id, displayName: ME.user.displayName, rsvp: 'accepted' }],
                kind: 'event',
                showAs: 'busy',
                visibility: 'default',
                conference: null,
                agendaDocId: null,
                rrule: null,
                seriesId: null,
                recurrenceInstanceStart: null,
                reminderMinutes: null,
                cancelledAt: '2026-12-06T12:00:00.000Z',
                cancelledById: ME.user.id,
                cancelledByDisplayName: ME.user.displayName,
                createdAt: AT,
                updatedAt: AT,
              },
            ],
            nextCursor: null,
          }),
      },
    });

    const user = userEvent.setup();
    await user.click(await smartScheduleButtonInUtc());

    await waitFor(() => expect(creates()).toHaveLength(1));
    expect(creates()[0].body.startLocal).toBe(`${firstDay}T14:00:00`);
  });

  it('never calls room or free/busy endpoints for guests', async () => {
    const { calls, creates } = setupSmartSchedule({ role: 'guest', handlers: {} });

    const user = userEvent.setup();
    await user.click(await smartScheduleButtonInUtc());

    await waitFor(() => expect(creates()).toHaveLength(1));
    expect(creates()[0].body.roomId).toBeNull();
    expect(calls.some((c) => c.path.includes('free-busy'))).toBe(false);
    expect(calls.some((c) => c.path.includes('rooms'))).toBe(false);
  });

  it('starts the search from the calendar zone today, not the computer day', async () => {
    // 2026-12-12T01:30Z is Saturday in UTC, still Friday 17:30 in Los Angeles: the zone today
    // (11 Dec) leads the week's candidates, so the first free slot lands on it, in the zone.
    setSystemTime(new Date('2026-12-12T01:30:00.000Z'));
    const { creates } = setupSmartSchedule({ handlers: {} });

    const user = userEvent.setup();
    const button = await screen.findByRole('button', { name: /Smart Schedule/i });
    // The provider pins its persisted zone while mounting, so the zone is set after it settles.
    act(() => useCalendarUiStore.setState({ primaryTimezone: 'PST (GMT-8)' }));
    await user.click(button);

    await waitFor(() => expect(creates()).toHaveLength(1));
    expect(creates()[0].body.startLocal).toBe('2026-12-11T14:00:00');
    expect(creates()[0].body.timeZone).toBe('America/Los_Angeles');
  });
});
