import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { API_ONLY, envelope, ME, tick } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { expectAbsent } from '../../../test/expectAbsent';
import { CalendarModule } from '../CalendarModule';

const AT = '2026-12-01T00:00:00.000Z';
const TEAM_ID = '0193b2c4-0000-7000-8000-000000000101';
const ROOM_ID = '0193b2c4-0000-7000-8000-000000000201';
const GRACE_ID = '0193b2c4-0000-7000-8000-0000000000a1';
const SINGLE = '0193b2c4-0000-7000-8000-0000000000d9';
const MASTER = '0193b2c4-0000-7000-8000-0000000000d1';
const K0 = '2026-12-07T10:00:00.000Z';
const K1 = '2026-12-10T10:00:00.000Z';

/** One EventResponse row: a booked event with Grace invited, organized by the caller. */
function eventRow(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: SINGLE,
    title: 'Design review',
    description: '',
    location: '',
    layer: 'rooms',
    color: 'amber',
    isAllDay: false,
    startAt: K0,
    endAt: '2026-12-07T11:00:00.000Z',
    startLocal: '2026-12-07T10:00:00',
    timeZone: 'UTC',
    durationMinutes: 60,
    startOn: null,
    endOn: null,
    organizerId: ME.user.id,
    organizerDisplayName: ME.user.displayName,
    roomId: ROOM_ID,
    teamId: null,
    attendees: [
      { userId: ME.user.id, displayName: ME.user.displayName, rsvp: 'accepted' },
      { userId: GRACE_ID, displayName: 'Grace Hopper', rsvp: 'needs_action' },
    ],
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
    createdAt: AT,
    updatedAt: AT,
    ...over,
  };
}

function occurrenceRow(key: string): Record<string, unknown> {
  return eventRow({
    id: MASTER,
    seriesId: MASTER,
    title: 'Platform standup',
    rrule: 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6',
    recurrenceInstanceStart: key,
    startAt: key,
    endAt: new Date(Date.parse(key) + 3_600_000).toISOString(),
    startLocal: key.slice(0, 19),
  });
}

type Handler = (req: { method: string; path: string; body: unknown }) => Response | Promise<Response>;
interface Call {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

async function setup(opts: {
  role: 'guest' | 'member';
  events: Record<string, unknown>[];
  handlers?: Record<string, Handler>;
}) {
  const calls: Call[] = [];
  const me = {
    ...ME,
    organization: { ...ME.organization, role: opts.role },
    capabilities: ['calendar', 'calendar.settings', 'calendar.events', 'calendar.recurrence', 'contacts', 'teams', 'chat'],
  };
  const defaults: Record<string, Handler> = {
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
            equipment: [],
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
          { id: TEAM_ID, handle: 'core', name: 'Core Platform', description: '', leadId: ME.user.id, autoSpace: false, defaultSpaceId: null, memberCount: 2, createdAt: AT, updatedAt: AT },
        ],
        nextCursor: null,
      }),
    'GET /v1/contacts/directory': () =>
      Response.json({
        data: [
          { id: ME.user.id, displayName: ME.user.displayName, email: ME.user.email, role: 'owner', managerId: null, teamIds: [TEAM_ID] },
          { id: GRACE_ID, displayName: 'Grace Hopper', email: 'grace@test', role: 'member', managerId: null, teamIds: [TEAM_ID] },
        ],
        nextCursor: null,
      }),
    [`GET /v1/teams/${TEAM_ID}/members`]: () =>
      Response.json({
        data: [
          { userId: ME.user.id, displayName: ME.user.displayName, role: 'lead', joinedAt: AT },
          { userId: GRACE_ID, displayName: 'Grace Hopper', role: 'member', joinedAt: AT },
        ],
        nextCursor: null,
      }),
    'GET /v1/calendar/events': () => Response.json({ data: opts.events, nextCursor: null }),
    [`GET /v1/calendar/events/${MASTER}`]: () => Response.json({ ...occurrenceRow(K0), seriesId: null, recurrenceInstanceStart: null }),
    'POST /v1/calendar/free-busy': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/calendar/rooms/timeline': () => Response.json({ data: [], nextCursor: null }),
    'POST /v1/calendar/rooms/availability': () => Response.json({ roomId: ROOM_ID, isAvailable: true, conflicts: [] }),
  };
  const merged = { ...defaults, ...opts.handlers };
  const fetch = async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const pathOnly = input.split('?')[0];
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ method, path: input, body });
    const handler = merged[`${method} ${pathOnly}`];
    return handler ? handler({ method, path: input, body }) : envelope(404, 'not_found');
  };
  const runtime = createAppRuntime(API_ONLY, null, {
    fetch,
    migrated: ['calendar', 'calendar.settings', 'contacts', 'teams', 'chat', 'calendar.recurrence'],
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/calendar', search: '' }}>
        <TooltipProvider>
          <CalendarModule />
        </TooltipProvider>
      </SessionGate>
    </QueryClientProvider>
  );
  await screen.findByRole('button', { name: /New Event/i });
  act(() => useCalendarUiStore.setState({ primaryTimezone: 'UTC (GMT+0)' }));
  return { calls };
}

function patches(calls: Call[]): Call[] {
  return calls.filter((c) => c.method === 'PATCH' && c.path.startsWith('/v1/calendar/events'));
}

async function retitleAndSave(nextTitle: string) {
  const user = userEvent.setup();
  const title = await screen.findByLabelText('Title');
  await user.clear(title);
  await user.type(title, nextTitle);
  await user.click(screen.getByRole('button', { name: 'Save Changes' }));
  return user;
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

describe('a guest editing an event they organize', () => {
  it('sends no roomId, layer, teamId, color or attendeeIds for a single event', async () => {
    const { calls } = await setup({
      role: 'guest',
      events: [eventRow({})],
      handlers: { [`PATCH /v1/calendar/events/${SINGLE}`]: () => Response.json(eventRow({ title: 'Design review v2' })) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Design review'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await retitleAndSave('Design review v2');

    await waitFor(() => expect(patches(calls).length).toBe(1));
    const body = patches(calls)[0].body;
    expect(body).toMatchObject({ title: 'Design review v2' });
    for (const field of ['roomId', 'layer', 'teamId', 'color', 'attendeeIds'] as const) {
      expect(body).not.toHaveProperty(field);
    }
  });

  it('sends no locked fields for an "all events" series edit either', async () => {
    const { calls } = await setup({
      role: 'guest',
      events: [occurrenceRow(K0), occurrenceRow(K1)],
      handlers: { [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(occurrenceRow(K0)) },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await retitleAndSave('Platform weekly');
    await user.click(await screen.findByRole('button', { name: /All events/ }));

    await waitFor(() => expect(patches(calls).length).toBe(1));
    const body = patches(calls)[0].body;
    expect(body).toMatchObject({ title: 'Platform weekly', editScope: 'all' });
    for (const field of ['roomId', 'layer', 'teamId', 'color', 'attendeeIds'] as const) {
      expect(body).not.toHaveProperty(field);
    }
  });

  it('still shows the guest the current attendees read-only', async () => {
    await setup({
      role: 'guest',
      events: [eventRow({})],
      handlers: { [`PATCH /v1/calendar/events/${SINGLE}`]: () => Response.json(eventRow({})) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Design review'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Grace Hopper')).toBeTruthy();
  });

  it('excludes the guest themself from the read-only attendee list and count', async () => {
    await setup({
      role: 'guest',
      events: [eventRow({})],
      handlers: { [`PATCH /v1/calendar/events/${SINGLE}`]: () => Response.json(eventRow({})) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Design review'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Attendees (1)')).toBeTruthy();
    const list = within(dialog).getByRole('list', { name: 'Attendees' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(1);
    expect(items[0].textContent).toContain('Grace Hopper');
    expect(items[0].textContent).not.toContain(ME.user.displayName);
  });

  it('shows no attendee list when the guest is the only attendee', async () => {
    await setup({
      role: 'guest',
      events: [eventRow({ attendees: [{ userId: ME.user.id, displayName: ME.user.displayName, rsvp: 'accepted' }] })],
      handlers: { [`PATCH /v1/calendar/events/${SINGLE}`]: () => Response.json(eventRow({})) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Design review'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Title')).toBeTruthy();
    await waitFor(() => expectAbsent(within(dialog).queryByRole('list', { name: 'Attendees' })));
    expectAbsent(within(dialog).queryByText(/Attendees \(/));
  });

  it('hides the calendar layer select and the room subtitle for a guest edit', async () => {
    await setup({
      role: 'guest',
      events: [eventRow({})],
      handlers: { [`PATCH /v1/calendar/events/${SINGLE}`]: () => Response.json(eventRow({})) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Design review'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(await screen.findByLabelText('Title')).toBeTruthy();
    await waitFor(() => expectAbsent(screen.queryByRole('combobox', { name: 'Calendar layer', hidden: true })));
    expect(screen.getByLabelText(/Location/)).toBeTruthy();
    await waitFor(() => expectAbsent(screen.queryByText(/reserve a meeting room/)));
  });

  it('hides the calendar layer select for a guest create too', async () => {
    await setup({ role: 'guest', events: [] });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    expect(await screen.findByLabelText('Title')).toBeTruthy();
    await waitFor(() => expectAbsent(screen.queryByRole('combobox', { name: 'Calendar layer', hidden: true })));
  });

  it('a guest switching a booked rooms event to all-day releases the room and leaves the rooms layer', async () => {
    const { calls } = await setup({
      role: 'guest',
      events: [eventRow({})],
      handlers: { [`PATCH /v1/calendar/events/${SINGLE}`]: () => Response.json(eventRow({ isAllDay: true })) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Design review'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(await screen.findByRole('switch', { name: 'All-day event' }));
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(patches(calls).length).toBe(1));
    expect(patches(calls)[0].body).toMatchObject({
      isAllDay: true,
      roomId: null,
      layer: 'personal',
      color: 'emerald',
    });
  });

  it('a guest keeping the stored room is refused an unbounded repeat rule in the form', async () => {
    const { calls } = await setup({
      role: 'guest',
      events: [occurrenceRow(K0), occurrenceRow(K1)],
      handlers: { [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(occurrenceRow(K0)) },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(await screen.findByRole('combobox', { name: 'Repeat ends' }));
    await user.click(await screen.findByRole('option', { name: 'Never' }));

    expect(await screen.findByText(/A repeating meeting room booking needs an end/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save Changes' }) as HTMLButtonElement).disabled).toBe(true);
    expect(patches(calls)).toEqual([]);
  });

  it('a guest toggling all-day on an occurrence sends the switch with the master dates for "all events"', async () => {
    const { calls } = await setup({
      role: 'guest',
      events: [occurrenceRow(K0), occurrenceRow(K1)],
      handlers: { [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(occurrenceRow(K0)) },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(await screen.findByRole('switch', { name: 'All-day event' }));
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));
    await user.click(await screen.findByRole('button', { name: /All events/ }));

    await waitFor(() => expect(patches(calls).length).toBe(1));
    const sent = patches(calls)[0].body;
    expect(sent).toMatchObject({ editScope: 'all', isAllDay: true, startOn: '2026-12-07', endOn: '2026-12-07' });
    for (const field of ['startLocal', 'timeZone', 'durationMinutes'] as const) {
      expect(sent).not.toHaveProperty(field);
    }
  });

  it('a member toggling all-day on an occurrence sends the switch with the master dates for "all events"', async () => {
    const { calls } = await setup({
      role: 'member',
      events: [occurrenceRow(K0), occurrenceRow(K1)],
      handlers: { [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(occurrenceRow(K0)) },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(await screen.findByRole('switch', { name: 'All-day event' }));
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));
    await user.click(await screen.findByRole('button', { name: /All events/ }));

    await waitFor(() => expect(patches(calls).length).toBe(1));
    const sent = patches(calls)[0].body;
    expect(sent).toMatchObject({ editScope: 'all', isAllDay: true, startOn: '2026-12-07', endOn: '2026-12-07' });
    for (const field of ['startLocal', 'timeZone', 'durationMinutes'] as const) {
      expect(sent).not.toHaveProperty(field);
    }
  });

  it('a guest saving an event with a meeting link sends no conference', async () => {
    const conference = { provider: 'achilles', meetingId: '0193b2c4-0000-7000-8000-0000000000c9', joinUrl: 'https://meet.test/review' };
    const { calls } = await setup({
      role: 'guest',
      events: [eventRow({ conference })],
      handlers: { [`PATCH /v1/calendar/events/${SINGLE}`]: () => Response.json(eventRow({ title: 'Design review v2', conference })) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Design review'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await retitleAndSave('Design review v2');

    await waitFor(() => expect(patches(calls).length).toBe(1));
    expect(patches(calls)[0].body).not.toHaveProperty('conference');
    expect(calls.filter((c) => c.path.includes('/conference'))).toEqual([]);
  });

  it("a member's unchanged save keeps the pre-existing request body", async () => {
    const { calls } = await setup({
      role: 'member',
      events: [eventRow({})],
      handlers: { [`PATCH /v1/calendar/events/${SINGLE}`]: () => Response.json(eventRow({})) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Design review'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(await screen.findByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(patches(calls).length).toBe(1));
    const sent = patches(calls)[0].body;
    expect(sent).toMatchObject({
      title: 'Design review',
      layer: 'rooms',
      color: 'amber',
      roomId: ROOM_ID,
      teamId: null,
      attendeeIds: [GRACE_ID],
      isAllDay: false,
      startLocal: '2026-12-07T10:00:00',
      timeZone: 'UTC',
      durationMinutes: 60,
    });
    expect(sent).not.toHaveProperty('conference');
  });

  it("a member's edit body still carries room, layer, color, team and attendees", async () => {
    const { calls } = await setup({
      role: 'member',
      events: [eventRow({})],
      handlers: { [`PATCH /v1/calendar/events/${SINGLE}`]: () => Response.json(eventRow({ title: 'Design review v2' })) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Design review'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(await screen.findByRole('combobox', { name: 'Calendar layer' })).toBeTruthy();
    await retitleAndSave('Design review v2');

    await waitFor(() => expect(patches(calls).length).toBe(1));
    expect(patches(calls)[0].body).toMatchObject({
      title: 'Design review v2',
      layer: 'rooms',
      color: 'amber',
      roomId: ROOM_ID,
      teamId: null,
      attendeeIds: [GRACE_ID],
    });
  });

  it('shows the new-meeting refusal and stays open on a guest this-and-following save', async () => {
    const conference = { provider: 'achilles', meetingId: '0193b2c4-0000-7000-8000-0000000000c9', joinUrl: 'https://meet.test/review' };
    const withMeeting = (key: string) => ({ ...occurrenceRow(key), conference });
    const { calls } = await setup({
      role: 'guest',
      events: [withMeeting(K0), withMeeting(K1)],
      handlers: {
        [`GET /v1/calendar/events/${MASTER}`]: () => Response.json({ ...withMeeting(K0), seriesId: null, recurrenceInstanceStart: null }),
        [`PATCH /v1/calendar/events/${MASTER}`]: () =>
          envelope(403, 'permission_denied', {
            message: 'Guests cannot host the new meeting this change would start. Change this event or all events instead.',
          }),
      },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await retitleAndSave('Platform weekly');
    await user.click(await screen.findByRole('button', { name: /This and following events/ }));

    expect(await screen.findByText(/Guests cannot host the new meeting this change would start/)).toBeTruthy();
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Title')).toBeTruthy();
    await waitFor(() => expect(patches(calls).length).toBe(1));
    expect(patches(calls)[0].body).toMatchObject({ title: 'Platform weekly', editScope: 'following' });
  });
});
