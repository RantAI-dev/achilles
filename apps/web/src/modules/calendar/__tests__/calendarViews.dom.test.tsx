import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { API_ONLY, envelope, ME, tick } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { expectAbsent } from '../../../test/expectAbsent';
import { CalendarModule } from '../CalendarModule';
import { pickCalendarView } from './pickCalendarView';
import { openAllHours } from './openAllHours';

// These tests read the full 24-hour grid.
beforeEach(openAllHours);

const AT = '2026-12-01T00:00:00.000Z';
const GRACE_ID = '0193b2c4-0000-7000-8000-0000000000a1';
const HIDDEN_ID = '0193b2c4-0000-7000-8000-0000000000a2';
const TEAM_ID = '0193b2c4-0000-7000-8000-000000000101';
const ROOM_ID = '0193b2c4-0000-7000-8000-000000000201';

const MIGRATED = ['calendar', 'calendar.settings', 'contacts', 'teams', 'chat'];

type Handler = (req: { method: string; path: string; body: unknown }) => Response | Promise<Response>;

function setupCalendar(opts: {
  role?: 'owner' | 'member' | 'guest';
  handlers: Record<string, Handler>;
}) {
  const calls: { method: string; path: string; body: unknown }[] = [];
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
        </TooltipProvider>
      </SessionGate>
    </QueryClientProvider>
  );

  return { calls, unmount: view.unmount };
}

// AchillesProvider loads the saved calendar preferences when it mounts, after beforeEach ran.
async function pinUtcAfterProviderInit() {
  await screen.findByRole('button', { name: /New Event/i });
  act(() => useCalendarUiStore.setState({ primaryTimezone: 'UTC (GMT+0)' }));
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
  await tick(10);
});

describe('CalendarModule views and transport wiring', () => {
  it('lists events in Day, Week and Month views from useCalendarEvents', async () => {
    setupCalendar({
      handlers: {
        'GET /v1/calendar/events': () =>
          Response.json({
            data: [
              {
                id: 'ev-1',
                title: 'Sprint Planning',
                description: '',
                location: 'Zoom',
                layer: 'team',
                color: 'blue',
                isAllDay: false,
                startAt: '2026-12-07T10:00:00.000Z',
                endAt: '2026-12-07T11:00:00.000Z',
                startLocal: '2026-12-07T10:00:00',
                timeZone: 'UTC',
                durationMinutes: 60,
                startOn: null,
                endOn: null,
                organizerId: ME.user.id,
                organizerDisplayName: ME.user.displayName,
                roomId: null,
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
              },
            ],
            nextCursor: null,
          }),
      },
    });

    expect(await screen.findByText('Sprint Planning')).toBeTruthy();

    const user = userEvent.setup();
    await pickCalendarView(user, 'Day');
    expect(await screen.findByText('Sprint Planning')).toBeTruthy();

    await pickCalendarView(user, 'Month');
    expect(await screen.findByText('Sprint Planning')).toBeTruthy();
  });

  it('draws teammates busy blocks, deduplicates matching visible events, and omits hidden entries', async () => {
    setupCalendar({
      handlers: {
        'GET /v1/calendar/events': () =>
          Response.json({
            data: [
              {
                id: 'ev-shared',
                title: 'Shared Sync',
                description: '',
                location: '',
                layer: 'team',
                color: 'blue',
                isAllDay: false,
                startAt: '2026-12-07T10:00:00.000Z',
                endAt: '2026-12-07T11:00:00.000Z',
                startLocal: '2026-12-07T10:00:00',
                timeZone: 'UTC',
                durationMinutes: 60,
                startOn: null,
                endOn: null,
                organizerId: ME.user.id,
                organizerDisplayName: ME.user.displayName,
                roomId: null,
                teamId: TEAM_ID,
                attendees: [
                  { userId: ME.user.id, displayName: ME.user.displayName, rsvp: 'accepted' },
                  { userId: GRACE_ID, displayName: 'Grace Hopper', rsvp: 'accepted' },
                ],
                kind: 'event',
                showAs: 'busy',
                visibility: 'default',
                conference: null,
                agendaDocId: null,
                cancelledAt: null,
                createdAt: AT,
                updatedAt: AT,
              },
            ],
            nextCursor: null,
          }),
        'POST /v1/calendar/free-busy': () =>
          Response.json({
            data: [
              {
                userId: GRACE_ID,
                visibility: 'free_busy',
                busy: [
                  {
                    startAt: '2026-12-07T10:00:00.000Z',
                    endAt: '2026-12-07T11:00:00.000Z',
                    showAs: 'busy',
                    ownerId: GRACE_ID,
                    ownerDisplayName: 'Grace Hopper',
                  },
                  {
                    startAt: '2026-12-07T14:00:00.000Z',
                    endAt: '2026-12-07T15:00:00.000Z',
                    showAs: 'busy',
                    ownerId: GRACE_ID,
                    ownerDisplayName: 'Grace Hopper',
                  },
                ],
              },
              {
                userId: HIDDEN_ID,
                visibility: 'hidden',
                busy: [
                  {
                    startAt: '2026-12-07T16:00:00.000Z',
                    endAt: '2026-12-07T17:00:00.000Z',
                    showAs: 'busy',
                    ownerId: HIDDEN_ID,
                    ownerDisplayName: 'Hidden User',
                  },
                ],
              },
            ],
            nextCursor: null,
          }),
      },
    });

    expect(await screen.findByText('Shared Sync')).toBeTruthy();
    const busyBlocks = await screen.findAllByText('Busy · Grace Hopper');
    expect(busyBlocks).toHaveLength(1);
    expectAbsent(screen.queryByText('Busy · Hidden User'));
  });

  it('draws Rooms view from useRoomTimeline and opens non-null eventId via useCalendarEvent', async () => {
    useCalendarUiStore.setState({ viewMode: 'rooms' });

    const { calls } = setupCalendar({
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
                startAt: '2026-12-07T09:00:00.000Z',
                endAt: '2026-12-07T10:00:00.000Z',
              },
              {
                roomId: ROOM_ID,
                eventId: 'ev-room-public',
                title: 'All Hands Prep',
                bookedById: GRACE_ID,
                bookedByDisplayName: 'Grace Hopper',
                startAt: '2026-12-07T11:00:00.000Z',
                endAt: '2026-12-07T12:00:00.000Z',
              },
            ],
            nextCursor: null,
          }),
        'GET /v1/calendar/events/ev-room-public': () =>
          Response.json({
            id: 'ev-room-public',
            title: 'All Hands Prep',
            description: '',
            location: 'Boardroom',
            layer: 'rooms',
            color: 'amber',
            isAllDay: false,
            startAt: '2026-12-07T11:00:00.000Z',
            endAt: '2026-12-07T12:00:00.000Z',
            startLocal: '2026-12-07T11:00:00',
            timeZone: 'UTC',
            durationMinutes: 60,
            startOn: null,
            endOn: null,
            organizerId: GRACE_ID,
            organizerDisplayName: 'Grace Hopper',
            roomId: ROOM_ID,
            teamId: null,
            attendees: [{ userId: GRACE_ID, displayName: 'Grace Hopper', rsvp: 'accepted' }],
            kind: 'event',
            showAs: 'busy',
            visibility: 'default',
            conference: null,
            agendaDocId: null,
            cancelledAt: null,
            createdAt: AT,
            updatedAt: AT,
          }),
      },
    });

    const privateBooking = await screen.findByText('Booked by Grace Hopper');
    expect(privateBooking.closest('button')).toBeNull();

    const user = userEvent.setup();
    await user.click(await screen.findByText('All Hands Prep'));
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'GET' && c.path === '/v1/calendar/events/ev-room-public')).toBe(true);
    });
  });

  it('checks room availability and attendee free-busy in the form before save', async () => {
    setupCalendar({
      handlers: {
        'POST /v1/calendar/rooms/availability': () =>
          Response.json({
            roomId: ROOM_ID,
            isAvailable: false,
            conflicts: [
              {
                bookedById: GRACE_ID,
                bookedByDisplayName: 'Grace Hopper',
                startAt: '2026-12-07T10:00:00.000Z',
                endAt: '2026-12-07T11:00:00.000Z',
              },
            ],
          }),
        'POST /v1/calendar/free-busy': () =>
          Response.json({
            data: [
              {
                userId: GRACE_ID,
                visibility: 'free_busy',
                busy: [
                  {
                    startAt: '2026-12-07T10:00:00.000Z',
                    endAt: '2026-12-07T11:00:00.000Z',
                    showAs: 'busy',
                    ownerId: GRACE_ID,
                    ownerDisplayName: 'Grace Hopper',
                  },
                ],
              },
              { userId: HIDDEN_ID, visibility: 'hidden', busy: [] },
            ],
            nextCursor: null,
          }),
      },
    });

    const user = userEvent.setup();
    await pinUtcAfterProviderInit();
    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    await user.type(await screen.findByLabelText('Title'), 'Design Sync');

    await user.click(screen.getByRole('button', { name: 'Add room' }));

    await user.click(screen.getByRole('button', { name: /Boardroom/i }));
    expect((await screen.findAllByText(/10:00–11:00 · Booked by Grace Hopper/))).toHaveLength(2);

    const saveBtn = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    await user.type(screen.getByRole('combobox', { name: 'Add guests' }), 'Grace{Enter}');
    await user.type(screen.getByRole('combobox', { name: 'Add guests' }), 'Hidden{Enter}');
    expect(await screen.findByText(/Grace Hopper is busy/)).toBeTruthy();
    expect(await screen.findByText(/Hidden User: availability hidden/)).toBeTruthy();
  });

  it('handles 409 room_booking_conflict, 409 conflict, and 400 invalid_request field errors', async () => {
    let mode: '409_booking' | '409_archived' | '400_fields' = '409_booking';
    let availCount = 0;

    setupCalendar({
      handlers: {
        'POST /v1/calendar/rooms/availability': () => {
          availCount += 1;
          if (availCount === 1) {
            return Response.json({ roomId: ROOM_ID, isAvailable: true, conflicts: [] });
          }
          return Response.json({
            roomId: ROOM_ID,
            isAvailable: false,
            conflicts: [
              {
                bookedById: GRACE_ID,
                bookedByDisplayName: 'Grace Hopper',
                startAt: '2026-12-07T10:00:00.000Z',
                endAt: '2026-12-07T11:00:00.000Z',
              },
            ],
          });
        },
        'POST /v1/calendar/events': () => {
          if (mode === '409_booking') return envelope(409, 'room_booking_conflict');
          if (mode === '409_archived') return envelope(409, 'conflict');
          return envelope(400, 'invalid_request', {
            errors: [{ field: '/title', code: 'too_short', message: 'Title is too short' }],
          });
        },
      },
    });

    const user = userEvent.setup();
    await pinUtcAfterProviderInit();
    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    await user.type(await screen.findByLabelText('Title'), 'Q4 Review');
    await user.click(screen.getByRole('button', { name: 'Add room' }));
    await user.click(screen.getByRole('button', { name: /Boardroom/i }));

    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findAllByText(/10:00–11:00 · Booked by Grace Hopper/))).toHaveLength(2);

    // Switch to no room and test 409 conflict & 400 invalid_request
    await user.click(screen.getByRole('button', { name: 'Remove room' }));
    mode = '409_archived';
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('This event was cancelled or its room was archived.')).toBeTruthy();

    mode = '400_fields';
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Title is too short')).toBeTruthy();
  });

  it('warns when the room availability check fails and keeps save allowed', async () => {
    setupCalendar({
      handlers: {
        'POST /v1/calendar/rooms/availability': () => envelope(500, 'internal_error'),
      },
    });

    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    await user.type(await screen.findByLabelText('Title'), 'Sync');
    await user.click(screen.getByRole('button', { name: 'Add room' }));
    await user.click(screen.getByRole('button', { name: /Boardroom/i }));

    expect(await screen.findByText('Could not check room availability.')).toBeTruthy();
    const saveBtn = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
  });

  it('lets the organizer edit and cancel an event while non-organizers see read-only', async () => {
    const { calls } = setupCalendar({
      handlers: {
        'GET /v1/calendar/events': () =>
          Response.json({
            data: [
              {
                id: 'ev-mine',
                title: 'My Event',
                description: '',
                location: '',
                layer: 'personal',
                color: 'emerald',
                isAllDay: false,
                startAt: '2026-12-07T10:00:00.000Z',
                endAt: '2026-12-07T11:00:00.000Z',
                startLocal: '2026-12-07T10:00:00',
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
                cancelledAt: null,
                createdAt: AT,
                updatedAt: AT,
              },
              {
                id: 'ev-theirs',
                title: 'Their Event',
                description: '',
                location: '',
                layer: 'team',
                color: 'blue',
                isAllDay: false,
                startAt: '2026-12-07T13:00:00.000Z',
                endAt: '2026-12-07T14:00:00.000Z',
                startLocal: '2026-12-07T13:00:00',
                timeZone: 'UTC',
                durationMinutes: 60,
                startOn: null,
                endOn: null,
                organizerId: GRACE_ID,
                organizerDisplayName: 'Grace Hopper',
                roomId: null,
                teamId: TEAM_ID,
                attendees: [
                  { userId: GRACE_ID, displayName: 'Grace Hopper', rsvp: 'accepted' },
                  { userId: ME.user.id, displayName: ME.user.displayName, rsvp: 'accepted' },
                ],
                kind: 'event',
                showAs: 'busy',
                visibility: 'default',
                conference: null,
                agendaDocId: null,
                cancelledAt: null,
                createdAt: AT,
                updatedAt: AT,
              },
            ],
            nextCursor: null,
          }),
        'PATCH /v1/calendar/events/ev-mine': () => Response.json({}),
        'DELETE /v1/calendar/events/ev-mine': () => new Response(null, { status: 204 }),
      },
    });

    const user = userEvent.setup();
    await user.click(await screen.findByText('Their Event'));
    expectAbsent(screen.queryByRole('button', { name: 'Edit' }));
    expectAbsent(screen.queryByRole('button', { name: 'Cancel Event' }));

    await user.click(screen.getByText('My Event'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const titleInput = await screen.findByLabelText('Title');
    await user.clear(titleInput);
    await user.type(titleInput, 'My Updated Event');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'PATCH' && c.path === '/v1/calendar/events/ev-mine')).toBe(true);
    });

    await user.click(screen.getByText('My Event'));
    await user.click(await screen.findByRole('button', { name: 'Cancel Event' }));
    await user.click(await screen.findByRole('button', { name: 'Confirm cancel' }));
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'DELETE' && c.path === '/v1/calendar/events/ev-mine')).toBe(true);
    });
  });

  it('cancelling from the month popover closes it without opening the New Event form', async () => {
    useCalendarUiStore.setState({ viewMode: 'month' });
    let deleted = false;
    const evMine = {
      id: 'ev-mine',
      title: 'My Event',
      description: '',
      location: '',
      layer: 'personal',
      color: 'emerald',
      isAllDay: false,
      startAt: '2026-12-07T10:00:00.000Z',
      endAt: '2026-12-07T11:00:00.000Z',
      startLocal: '2026-12-07T10:00:00',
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
      cancelledAt: null,
      createdAt: AT,
      updatedAt: AT,
    };
    const { calls } = setupCalendar({
      handlers: {
        'GET /v1/calendar/events': () =>
          Response.json({ data: deleted ? [] : [evMine], nextCursor: null }),
        'DELETE /v1/calendar/events/ev-mine': () => {
          deleted = true;
          return new Response(null, { status: 204 });
        },
      },
    });

    const user = userEvent.setup();
    await user.click(await screen.findByText('My Event'));
    await user.click(await screen.findByRole('button', { name: 'Cancel Event' }));
    await user.click(await screen.findByRole('button', { name: 'Confirm cancel' }));
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'DELETE' && c.path === '/v1/calendar/events/ev-mine')).toBe(true);
    });
    await waitFor(() => {
      expectAbsent(screen.queryByRole('button', { name: 'Cancel Event' }));
    });
    expectAbsent(screen.queryByText('My Event'));
    expectAbsent(screen.queryByLabelText('Title'));
    expectAbsent(screen.queryByRole('button', { name: 'Save' }));
    expect(useCalendarUiStore.getState().createEventModalOpen).toBe(false);
  });

  it('uses working days, hours, week start and holidays from useOrgCalendarSettings and restricts guests', async () => {
    const { calls } = setupCalendar({
      role: 'guest',
      handlers: {
        'GET /v1/calendar/holidays': () =>
          Response.json({
            data: [{ id: 'h-1', name: 'Company Day', occursOn: '2026-12-07', kind: 'company', createdAt: AT, updatedAt: AT }],
            nextCursor: null,
          }),
      },
    });

    expect(await screen.findByText('Company Day')).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^View:/ }));
    expect(await screen.findByRole('menuitemradio', { name: /^Month/ })).toBeTruthy();
    expect(screen.queryByRole('menuitemradio', { name: /^Rooms/ }) === null).toBe(true);
    expect(calls.some((c) => c.path.includes('free-busy') || c.path.includes('rooms'))).toBe(false);
  });
});
