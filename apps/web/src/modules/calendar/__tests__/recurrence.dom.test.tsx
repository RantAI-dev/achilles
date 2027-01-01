import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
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
import { openAllHours } from './openAllHours';

// These tests read the full 24-hour grid.
beforeEach(openAllHours);

const AT = '2026-12-01T00:00:00.000Z';
const TEAM_ID = '0193b2c4-0000-7000-8000-000000000101';
const ROOM_ID = '0193b2c4-0000-7000-8000-000000000201';
const GRACE_ID = '0193b2c4-0000-7000-8000-0000000000a1';
const MASTER = '0193b2c4-0000-7000-8000-0000000000d1';
const EXCEPTION = '0193b2c4-0000-7000-8000-0000000000d2';
/** Monday and Thursday 10:00 UTC: the instance keys of the series below, two of them in one week view. */
const K0 = '2026-12-07T10:00:00.000Z';
const K1 = '2026-12-10T10:00:00.000Z';
const K2 = '2026-12-14T10:00:00.000Z';
const SERIES_RULE = 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6';

const MIGRATED_BASE = ['calendar', 'calendar.settings', 'contacts', 'teams', 'chat'];

type Handler = (req: { method: string; path: string; body: unknown }) => Response | Promise<Response>;
interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** One EventResponse row: the fields the views and the form read. */
function eventRow(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: MASTER,
    title: 'Platform standup',
    description: '',
    location: '',
    layer: 'team',
    color: 'blue',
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
    roomId: null,
    teamId: TEAM_ID,
    attendees: [{ userId: ME.user.id, displayName: ME.user.displayName, rsvp: 'accepted' }],
    kind: 'event',
    showAs: 'busy',
    visibility: 'default',
    conference: null,
    agendaDocId: null,
    rrule: SERIES_RULE,
    seriesId: null,
    recurrenceInstanceStart: null,
    reminderMinutes: null,
    cancelledAt: null,
    createdAt: AT,
    updatedAt: AT,
    ...over,
  };
}

/** Occurrence `key` of the master series, as the server sends it: seriesId is its own id, with its key and the rule. */
function occurrence(key: string): Record<string, unknown> {
  const wall = key.slice(0, 19);
  const endMs = Date.parse(key) + 60 * 60_000;
  return eventRow({
    seriesId: MASTER,
    startAt: key,
    endAt: new Date(endMs).toISOString(),
    startLocal: wall,
    recurrenceInstanceStart: key,
  });
}

async function setupRecurrence(opts: { events?: Record<string, unknown>[]; handlers?: Record<string, Handler>; withRecurrence?: boolean }) {
  const calls: Call[] = [];
  const withRecurrence = opts.withRecurrence ?? true;
  const me = {
    ...ME,
    organization: { ...ME.organization, role: 'owner' },
    capabilities: ['calendar', 'calendar.settings', 'calendar.events', ...(withRecurrence ? ['calendar.recurrence'] : []), 'contacts', 'teams', 'chat'],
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
    'GET /v1/calendar/events': () => Response.json({ data: opts.events ?? [], nextCursor: null }),
    [`GET /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({})),
    'POST /v1/calendar/free-busy': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/calendar/rooms/timeline': () => Response.json({ data: [], nextCursor: null }),
    'POST /v1/calendar/rooms/availability': () => Response.json({ roomId: ROOM_ID, isAvailable: true, conflicts: [] }),
  };
  const merged = { ...defaults, ...opts.handlers };
  const fetch = async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const pathOnly = input.split('?')[0];
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: input, body });
    const handler = merged[`${method} ${pathOnly}`];
    return handler ? handler({ method, path: input, body }) : envelope(404, 'not_found');
  };
  const migrated = withRecurrence ? [...MIGRATED_BASE, 'calendar.recurrence'] : MIGRATED_BASE;
  const runtime = createAppRuntime(API_ONLY, null, { fetch, migrated });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/calendar', search: '' }}>
        <TooltipProvider>
          <CalendarModule />
        </TooltipProvider>
      </SessionGate>
    </QueryClientProvider>
  );
  await pinUtcAfterProviderInit();
  return { calls };
}

/** The event-write calls of one method, in order (free/busy and availability POSTs are not events). */
function writes(calls: Call[], method: string): Call[] {
  return calls.filter((c) => c.method === method && c.path.startsWith('/v1/calendar/events'));
}

async function pinUtcAfterProviderInit() {
  await screen.findByRole('button', { name: /New Event/i });
  act(() => useCalendarUiStore.setState({ primaryTimezone: 'UTC (GMT+0)' }));
}

// A date of the current year is written without its year, so these tests stay in December 2026.
beforeEach(() => {
  setSystemTime(new Date('2026-12-20T09:00:00.000Z'));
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
  setSystemTime();
  cleanup();
  await tick(10);
});

describe('recurring events in the Calendar form and views', () => {
  it('creating a weekly series sends the canonical rule and shows the next occurrences', async () => {
    const { calls } = await setupRecurrence({
      handlers: {
        'POST /v1/calendar/events': (req) => Response.json(eventRow({ ...(req.body as object), id: MASTER }), { status: 201 }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    await user.type(await screen.findByLabelText('Title'), 'Platform standup');

    await user.click(screen.getByRole('combobox', { name: 'Repeat' }));
    await user.click(await screen.findByRole('option', { name: 'Weekly' }));
    await user.click(screen.getByRole('button', { name: 'Thu' }));
    const count = screen.getByLabelText('Occurrences');
    await user.clear(count);
    await user.type(count, '6');

    expect(await screen.findByText('Next occurrences (6 in total)')).toBeTruthy();
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Mon, Dec 7 · 10:00',
      'Thu, Dec 10 · 10:00',
      'Mon, Dec 14 · 10:00',
      'Thu, Dec 17 · 10:00',
      'Mon, Dec 21 · 10:00',
    ]);

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(writes(calls, 'POST').length).toBe(1));
    expect(writes(calls, 'POST')[0]).toEqual({
      method: 'POST',
      path: '/v1/calendar/events',
      body: expect.objectContaining({
        title: 'Platform standup',
        isAllDay: false,
        startLocal: '2026-12-07T10:00:00',
        timeZone: 'UTC',
        durationMinutes: 60,
        rrule: 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6',
      }),
    });
  });

  it('a room series with no end is refused before submit, with the readable message', async () => {
    const { calls } = await setupRecurrence({});
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    await user.type(await screen.findByLabelText('Title'), 'Design review');
    await user.click(screen.getByRole('combobox', { name: 'Repeat' }));
    await user.click(await screen.findByRole('option', { name: 'Weekly' }));
    await user.click(screen.getByRole('button', { name: 'Add room' }));
    await user.click(screen.getByRole('button', { name: /Boardroom/i }));
    await user.click(screen.getByRole('combobox', { name: 'Repeat ends' }));
    await user.click(await screen.findByRole('option', { name: 'Never' }));

    expect(await screen.findByText(/A repeating meeting room booking needs an end/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    expect(writes(calls, 'POST')).toEqual([]);
  });

  it('without calendar.recurrence the form has no repeat control and saves as before', async () => {
    const { calls } = await setupRecurrence({ withRecurrence: false, events: [occurrence(K0)] });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Platform standup'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    expectAbsent(screen.queryByRole('combobox', { name: 'Repeat' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(writes(calls, 'PATCH').length).toBe(1));
    expect(writes(calls, 'PATCH')[0].body).not.toHaveProperty('editScope');
  });

  it('two occurrences of one series are two items, and selecting one opens that occurrence', async () => {
    await setupRecurrence({ events: [occurrence(K0), occurrence(K1)] });
    const user = userEvent.setup();
    const items = await screen.findAllByText('Platform standup');
    expect(items.length).toBe(2);
    // Each timed occurrence in the week view carries the repeat mark.
    expect(screen.getAllByLabelText('Repeats').length).toBe(2);
    await user.click(items[1]);
    expect(await screen.findByText(/Thu, Dec 10 · 10:00–11:00/)).toBeTruthy();
    expect(screen.getByText('Weekly on Monday and Thursday, 6 times')).toBeTruthy();
  });

  it('editing an occurrence with "This and following events" sends that scope and its instance key', async () => {
    const { calls } = await setupRecurrence({
      events: [occurrence(K0), occurrence(K1), occurrence(K2)],
      handlers: { [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({ title: 'Platform sync' })) },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const title = await screen.findByLabelText('Title');
    await user.clear(title);
    await user.type(title, 'Platform sync');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /This and following events/ }));

    await waitFor(() => expect(writes(calls, 'PATCH').length).toBe(1));
    expect(writes(calls, 'PATCH')[0]).toEqual({
      method: 'PATCH',
      path: `/v1/calendar/events/${MASTER}`,
      body: expect.objectContaining({ title: 'Platform sync', editScope: 'following', instanceStart: K1, startLocal: '2026-12-10T10:00:00' }),
    });
    expect(writes(calls, 'PATCH')[0].body).not.toHaveProperty('rrule');
  });

  it('editing an occurrence with "All events" sends no instance key and the series start', async () => {
    const { calls } = await setupRecurrence({
      events: [occurrence(K0), occurrence(K1)],
      handlers: { [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({})) },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /All events/ }));

    await waitFor(() => expect(writes(calls, 'PATCH').length).toBe(1));
    const patch = writes(calls, 'PATCH')[0];
    expect(patch.path).toBe(`/v1/calendar/events/${MASTER}`);
    expect(patch.body).toMatchObject({ editScope: 'all', startLocal: '2026-12-07T10:00:00', timeZone: 'UTC', durationMinutes: 60 });
    expect(patch.body).not.toHaveProperty('instanceStart');
    expect(patch.body).not.toHaveProperty('rrule');
  });

  it('editing a changed rule hides "This event", and sends the new rule for "All events"', async () => {
    const { calls } = await setupRecurrence({
      events: [occurrence(K0), occurrence(K1)],
      handlers: { [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({})) },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[0]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const count = await screen.findByLabelText('Occurrences');
    await user.clear(count);
    await user.type(count, '4');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('button', { name: /All events/ })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /This event/ }));
    await user.click(screen.getByRole('button', { name: /All events/ }));

    await waitFor(() => expect(writes(calls, 'PATCH').length).toBe(1));
    expect(writes(calls, 'PATCH')[0].body).toMatchObject({ editScope: 'all', rrule: 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=4' });
  });

  it('an exception row edits "This event" on its own id, with no instance key', async () => {
    const { calls } = await setupRecurrence({
      events: [
        eventRow({
          id: EXCEPTION,
          seriesId: MASTER,
          rrule: null,
          recurrenceInstanceStart: K1,
          startAt: '2026-12-09T10:00:00.000Z',
          endAt: '2026-12-09T11:00:00.000Z',
          startLocal: '2026-12-09T10:00:00',
        }),
      ],
      handlers: { [`PATCH /v1/calendar/events/${EXCEPTION}`]: () => Response.json(eventRow({ id: EXCEPTION })) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Platform standup'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    expectAbsent(screen.queryByRole('combobox', { name: 'Repeat' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /This event/ }));

    await waitFor(() => expect(writes(calls, 'PATCH').length).toBe(1));
    const patch = writes(calls, 'PATCH')[0];
    expect(patch.path).toBe(`/v1/calendar/events/${EXCEPTION}`);
    expect(patch.body).toMatchObject({ editScope: 'this' });
    expect(patch.body).not.toHaveProperty('instanceStart');
  });

  it('cancelling one occurrence sends the scope and its key; "All events" sends no key', async () => {
    const { calls } = await setupRecurrence({
      events: [occurrence(K0), occurrence(K1)],
      handlers: {
        [`DELETE /v1/calendar/events/${MASTER}`]: () => new Response(null, { status: 204 }),
      },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Cancel Event' }));
    await user.click(await screen.findByRole('button', { name: /This event/ }));

    await waitFor(() => expect(writes(calls, 'DELETE').length).toBe(1));
    expect(writes(calls, 'DELETE')[0].path).toBe(
      `/v1/calendar/events/${MASTER}?editScope=this&instanceStart=${encodeURIComponent(K1)}`,
    );

    await user.click((await screen.findAllByText('Platform standup'))[0]);
    await user.click(await screen.findByRole('button', { name: 'Cancel Event' }));
    await user.click(await screen.findByRole('button', { name: /All events/ }));
    await waitFor(() => expect(writes(calls, 'DELETE').length).toBe(2));
    expect(writes(calls, 'DELETE')[1].path).toBe(`/v1/calendar/events/${MASTER}?editScope=all`);
  });

  it('an all-events rule that drops Monday starts the series on its first Thursday', async () => {
    const { calls } = await setupRecurrence({
      events: [occurrence(K0), occurrence(K1)],
      handlers: { [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({})) },
    });
    const user = userEvent.setup();
    // The Thursday occurrence opens with the whole series: chips and preview from its Monday start.
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    expect((await screen.findByRole('button', { name: 'Mon' })).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Thu' }).getAttribute('aria-pressed')).toBe('true');
    expect(await screen.findByText('Next occurrences (6 in total)')).toBeTruthy();
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)[0]).toBe('Mon, Dec 7 · 10:00');

    await user.click(screen.getByRole('button', { name: 'Mon' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const allButton = await screen.findByRole('button', { name: /All events/ });
    expect((allButton as HTMLButtonElement).disabled).toBe(false);
    await user.click(allButton);

    await waitFor(() => expect(writes(calls, 'PATCH').length).toBe(1));
    expect(writes(calls, 'PATCH')[0].body).toMatchObject({
      editScope: 'all',
      startLocal: '2026-12-10T10:00:00',
      rrule: 'FREQ=WEEKLY;BYDAY=TH;COUNT=6',
    });
    expect(writes(calls, 'PATCH')[0].body).not.toHaveProperty('instanceStart');
    expectAbsent(screen.queryByText('The first occurrence must fall on one of the repeat days.'));
  });

  it('the same Thursday rule is valid from the occurrence and sends for "This and following events"', async () => {
    const { calls } = await setupRecurrence({
      events: [occurrence(K0), occurrence(K1)],
      handlers: { [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({})) },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByText('Next occurrences (6 in total)');
    await user.click(screen.getByRole('button', { name: 'Mon' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /This and following events/ }));

    await waitFor(() => expect(writes(calls, 'PATCH').length).toBe(1));
    expect(writes(calls, 'PATCH')[0]).toMatchObject({
      path: `/v1/calendar/events/${MASTER}`,
      body: expect.objectContaining({
        editScope: 'following',
        instanceStart: K1,
        rrule: 'FREQ=WEEKLY;BYDAY=TH;COUNT=5',
        startLocal: '2026-12-10T10:00:00',
      }),
    });
  });

  it('a rule valid only from the series start can be saved from an occurrence and sends for "All events"', async () => {
    const { calls } = await setupRecurrence({
      events: [occurrence(K0), occurrence(K1)],
      handlers: { [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({})) },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByText('Next occurrences (6 in total)');
    await user.click(screen.getByRole('button', { name: 'Thu' }));
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    await user.click(save);
    await user.click(await screen.findByRole('button', { name: /All events/ }));

    await waitFor(() => expect(writes(calls, 'PATCH').length).toBe(1));
    const sent = writes(calls, 'PATCH')[0];
    expect(sent.path).toBe(`/v1/calendar/events/${MASTER}`);
    expect(sent.body).toMatchObject({ editScope: 'all', rrule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=6' });
    expect(sent.body).not.toHaveProperty('instanceStart');
  });

  it('"All events" cannot be chosen while the series start is still loading', async () => {
    const { calls } = await setupRecurrence({
      events: [occurrence(K0), occurrence(K1)],
      handlers: { [`GET /v1/calendar/events/${MASTER}`]: () => new Promise<Response>(() => {}) },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(await screen.findByRole('button', { name: 'Save' }));

    expect((await screen.findByRole('button', { name: /All events/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(await screen.findByText('Loading the series…')).toBeTruthy();
    expect(writes(calls, 'PATCH')).toEqual([]);
  });

  it('"All events" shows an error when the series cannot be loaded', async () => {
    const { calls } = await setupRecurrence({
      events: [occurrence(K0), occurrence(K1)],
      handlers: { [`GET /v1/calendar/events/${MASTER}`]: () => envelope(404, 'not_found') },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(await screen.findByRole('button', { name: 'Save' }));

    expect((await screen.findByRole('button', { name: /All events/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(await screen.findByText('The series could not be loaded.')).toBeTruthy();
    expect(writes(calls, 'PATCH')).toEqual([]);
  });

  it('a 409 on an exception edit lists the clashing dates via the exception row itself', async () => {
    let clash = false;
    const { calls } = await setupRecurrence({
      events: [
        eventRow({
          id: EXCEPTION,
          seriesId: MASTER,
          rrule: null,
          roomId: ROOM_ID,
          recurrenceInstanceStart: K1,
          startAt: '2026-12-09T10:00:00.000Z',
          endAt: '2026-12-09T11:00:00.000Z',
          startLocal: '2026-12-09T10:00:00',
        }),
      ],
      handlers: {
        [`PATCH /v1/calendar/events/${EXCEPTION}`]: () => envelope(409, 'room_booking_conflict'),
        'POST /v1/calendar/rooms/availability': (req) => {
          const body = req.body as Record<string, unknown>;
          // The server's own rule (queries.rs): a scope needs its instance key, or the call is a 400.
          if ((body.editScope === 'this' || body.editScope === 'following') && !body.instanceStart) {
            return envelope(400, 'invalid_request');
          }
          return Response.json({
            roomId: ROOM_ID,
            isAvailable: !clash,
            conflicts: clash
              ? [
                  { startAt: K2, endAt: '2026-12-14T11:00:00.000Z', bookedById: GRACE_ID, bookedByDisplayName: 'Grace Hopper' },
                  { startAt: '2026-12-17T10:00:00.000Z', endAt: '2026-12-17T11:00:00.000Z', bookedById: GRACE_ID, bookedByDisplayName: 'Grace Hopper' },
                ]
              : [],
          });
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Platform standup'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByLabelText('Title');
    clash = true;
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /This event/ }));

    expect(await screen.findByText('This room is already booked for the selected time.')).toBeTruthy();
    expect((await screen.findAllByText(/Mon, Dec 14 · 10:00–11:00 · Booked by Grace Hopper/))).toHaveLength(2);
    expect((await screen.findAllByText(/Thu, Dec 17 · 10:00–11:00 · Booked by Grace Hopper/))).toHaveLength(2);
    const availability = calls.filter((c) => c.path === '/v1/calendar/rooms/availability');
    const last = availability[availability.length - 1].body as Record<string, unknown>;
    expect(last).toMatchObject({ excludeEventId: EXCEPTION });
    expect(last).not.toHaveProperty('editScope');
    expect(last).not.toHaveProperty('instanceStart');
  });

  it('a 409 on a scoped edit lists each clashing occurrence date from availability', async () => {
    let clash = false;
    const { calls } = await setupRecurrence({
      events: [{ ...occurrence(K0), roomId: ROOM_ID }, { ...occurrence(K1), roomId: ROOM_ID }],
      handlers: {
        [`PATCH /v1/calendar/events/${MASTER}`]: () => envelope(409, 'room_booking_conflict'),
        'POST /v1/calendar/rooms/availability': () =>
          Response.json({
            roomId: ROOM_ID,
            isAvailable: !clash,
            conflicts: clash
              ? [
                  { startAt: K2, endAt: '2026-12-14T11:00:00.000Z', bookedById: GRACE_ID, bookedByDisplayName: 'Grace Hopper' },
                  { startAt: '2026-12-17T10:00:00.000Z', endAt: '2026-12-17T11:00:00.000Z', bookedById: GRACE_ID, bookedByDisplayName: 'Grace Hopper' },
                ]
              : [],
          }),
      },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[0]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    clash = true;
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /This and following events/ }));

    expect(await screen.findByText('This room is already booked for the selected time.')).toBeTruthy();
    expect((await screen.findAllByText(/Mon, Dec 14 · 10:00–11:00 · Booked by Grace Hopper/))).toHaveLength(2);
    expect((await screen.findAllByText(/Thu, Dec 17 · 10:00–11:00 · Booked by Grace Hopper/))).toHaveLength(2);
    const availability = calls.filter((c) => c.path === '/v1/calendar/rooms/availability');
    expect(availability[availability.length - 1].body).toMatchObject({ excludeEventId: MASTER, editScope: 'following', instanceStart: K0 });
  });

  // The availability check must use the shifted series start an "all" save sends (the master
  // date at the form's time), not the opened occurrence's date, before any scope is chosen.
  it('checks availability at the shifted series start before a scope is chosen', async () => {
    const { calls } = await setupRecurrence({
      events: [{ ...occurrence(K0), roomId: ROOM_ID }, { ...occurrence(K1), roomId: ROOM_ID }],
      handlers: {
        [`GET /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({ roomId: ROOM_ID })),
      },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(await screen.findByRole('combobox', { name: 'Start time' }));
    await user.click(await screen.findByRole('option', { name: '11:00' }));

    await waitFor(() => {
      const availability = calls.filter((c) => c.path === '/v1/calendar/rooms/availability');
      expect(availability[availability.length - 1]?.body).toMatchObject({
        startLocal: '2026-12-07T11:00:00',
        timeZone: 'UTC',
        durationMinutes: 60,
        excludeEventId: MASTER,
        editScope: 'all',
      });
    });
  });

  it('rechecks availability at the shifted series start after a 409 on an "all" save', async () => {
    const { calls } = await setupRecurrence({
      events: [{ ...occurrence(K0), roomId: ROOM_ID }, { ...occurrence(K1), roomId: ROOM_ID }],
      handlers: {
        [`GET /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({ roomId: ROOM_ID })),
        [`PATCH /v1/calendar/events/${MASTER}`]: () => envelope(409, 'room_booking_conflict'),
      },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(await screen.findByRole('combobox', { name: 'Start time' }));
    await user.click(await screen.findByRole('option', { name: '11:00' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /All events/ }));

    await waitFor(() => {
      const availability = calls.filter((c) => c.path === '/v1/calendar/rooms/availability');
      expect(availability[availability.length - 1]?.body).toMatchObject({
        startLocal: '2026-12-07T11:00:00',
        timeZone: 'UTC',
        durationMinutes: 60,
        excludeEventId: MASTER,
        editScope: 'all',
      });
    });
  });

  // Before the master loads, a moved time on a "following" check must send the stored rule
  // with the shifted start, so the API expands the later dates at the new time — not the
  // stored tail at the old one.
  it('a moved time on "this and following" before the series loads sends the stored rule at the shifted start', async () => {
    const { calls } = await setupRecurrence({
      events: [{ ...occurrence(K0), roomId: ROOM_ID }, { ...occurrence(K1), roomId: ROOM_ID }],
      handlers: {
        [`GET /v1/calendar/events/${MASTER}`]: () => new Promise<Response>(() => {}),
        [`PATCH /v1/calendar/events/${MASTER}`]: () => envelope(409, 'room_booking_conflict'),
      },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(await screen.findByRole('combobox', { name: 'Start time' }));
    await user.click(await screen.findByRole('option', { name: '15:00' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /This and following events/ }));
    await screen.findByText('This room is already booked for the selected time.');

    await waitFor(() => {
      const availability = calls.filter((c) => c.path === '/v1/calendar/rooms/availability');
      expect(availability[availability.length - 1]?.body).toMatchObject({
        startLocal: '2026-12-10T15:00:00', timeZone: 'UTC', durationMinutes: 60,
        excludeEventId: MASTER, editScope: 'following', instanceStart: K1, rrule: SERIES_RULE,
      });
    });
  });

  it('a moved date before the series loads sends the weekday-shifted rule at the new date', async () => {
    const { calls } = await setupRecurrence({
      events: [{ ...occurrence(K0), roomId: ROOM_ID }, { ...occurrence(K1), roomId: ROOM_ID }],
      handlers: {
        [`GET /v1/calendar/events/${MASTER}`]: () => new Promise<Response>(() => {}),
      },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(await screen.findByRole('button', { name: 'Event date' }));
    await waitFor(() => expect(document.querySelector('[role="grid"]') !== null).toBe(true));
    const grid = document.querySelector<HTMLElement>('[role="grid"]')!;
    const day = [...grid.querySelectorAll<HTMLButtonElement>('button[aria-label]')]
      .find((b) => /December 11th/.test(b.getAttribute('aria-label') ?? ''));
    expect(day).toBeTruthy();
    await user.click(day!);
    await waitFor(() => expect(document.querySelector('[role="grid"]') === null).toBe(true));

    await waitFor(() => {
      const availability = calls.filter((c) => c.path === '/v1/calendar/rooms/availability');
      expect(availability[availability.length - 1]?.body).toMatchObject({
        startLocal: '2026-12-11T10:00:00', timeZone: 'UTC', durationMinutes: 60,
        excludeEventId: MASTER, editScope: 'all', rrule: 'FREQ=WEEKLY;BYDAY=MO,FR;COUNT=6',
      });
    });
  });

  it('a room series clashing on one Wednesday names that Wednesday in the footer and marks its preview row', async () => {
    await setupRecurrence({
      handlers: {
        'POST /v1/calendar/rooms/availability': () =>
          Response.json({
            roomId: ROOM_ID,
            isAvailable: false,
            conflicts: [
              { startAt: '2026-12-16T10:00:00.000Z', endAt: '2026-12-16T11:00:00.000Z', bookedById: GRACE_ID, bookedByDisplayName: 'Grace Hopper' },
            ],
          }),
      },
    });
    act(() => useCalendarUiStore.setState({ selectedDate: '2026-12-09' }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    await user.type(await screen.findByLabelText('Title'), 'Design review');
    await user.click(screen.getByRole('combobox', { name: 'Repeat' }));
    await user.click(await screen.findByRole('option', { name: 'Weekly' }));
    await user.click(screen.getByRole('button', { name: 'Thu' }));
    await user.click(screen.getByRole('button', { name: 'Add room' }));
    await user.click(screen.getByRole('button', { name: /Boardroom/i }));

    expect((await screen.findByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    const footer = await screen.findByText(/Room conflicts: Wed, Dec 16/);
    expect(footer.textContent).toContain('Wed, Dec 16 · 10:00–11:00 · Booked by Grace Hopper');
    const rows = screen.getAllByRole('listitem').map((li) => li.textContent);
    expect(rows).toContain('Wed, Dec 16 · 10:00 · room booked');
    expect(rows.filter((row) => row?.includes('room booked'))).toHaveLength(1);
  });

  it('saving only a new title keeps a 23:31 start and notes the hours are outside working hours', async () => {
    const { calls } = await setupRecurrence({
      events: [
        eventRow({
          rrule: null,
          seriesId: null,
          recurrenceInstanceStart: null,
          title: 'Night deploy',
          startAt: '2026-12-07T23:31:00.000Z',
          endAt: '2026-12-08T00:31:00.000Z',
          startLocal: '2026-12-07T23:31:00',
          durationMinutes: 60,
        }),
      ],
      handlers: { [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({ title: 'Night deploy v2', rrule: null })) },
    });
    const user = userEvent.setup();
    // The event crosses midnight, so the next day draws its last 31 minutes too.
    await user.click((await screen.findAllByText('Night deploy'))[0]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const title = await screen.findByLabelText('Title');
    await user.clear(title);
    await user.type(title, 'Night deploy v2');

    expect(screen.getByRole('combobox', { name: 'Start time' }).textContent).toContain('23:31');
    expect(await screen.findByText('This time is outside your working hours.')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(writes(calls, 'PATCH').length).toBe(1));
    expect(writes(calls, 'PATCH')[0].body).toMatchObject({
      title: 'Night deploy v2',
      startLocal: '2026-12-07T23:31:00',
      timeZone: 'UTC',
      durationMinutes: 60,
    });
    expect(writes(calls, 'PATCH')[0].body).not.toHaveProperty('editScope');
  });

  it('saving only a new title keeps a three-hour length that runs past working hours', async () => {
    const { calls } = await setupRecurrence({
      events: [
        eventRow({
          rrule: null,
          seriesId: null,
          recurrenceInstanceStart: null,
          title: 'Workshop',
          startAt: '2026-12-07T16:00:00.000Z',
          endAt: '2026-12-07T19:00:00.000Z',
          startLocal: '2026-12-07T16:00:00',
          durationMinutes: 180,
        }),
      ],
      handlers: { [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({ title: 'Workshop v2', rrule: null })) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Workshop'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const title = await screen.findByLabelText('Title');
    await user.clear(title);
    await user.type(title, 'Workshop v2');

    expect(screen.getByRole('combobox', { name: 'Event duration' }).textContent).toContain('3 hours');
    expect(await screen.findByText('This time is outside your working hours.')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(writes(calls, 'PATCH').length).toBe(1));
    expect(writes(calls, 'PATCH')[0].body).toMatchObject({
      title: 'Workshop v2',
      startLocal: '2026-12-07T16:00:00',
      timeZone: 'UTC',
      durationMinutes: 180,
    });
  });

  const MONDAY_RULE = 'FREQ=WEEKLY;BYDAY=MO;COUNT=6';

  async function openMondaySeriesEdit(user: ReturnType<typeof userEvent.setup>) {
    await user.click((await screen.findAllByText('Platform standup'))[0]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByLabelText('Title');
    await user.click(screen.getByRole('button', { name: 'Event date' }));
    const days = await screen.findAllByRole('button', { name: /December 8th/ });
    await user.click(days[days.length - 1]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Event date' }).textContent).toContain('Tue, Dec 8'));
  }

  function mondaySeriesEvents() {
    return [{ ...occurrence(K0), rrule: MONDAY_RULE }];
  }

  it('checks availability at the same start the "all" PATCH sends when Thursday moves to Friday', async () => {
    const { calls } = await setupRecurrence({
      events: [{ ...occurrence(K0), roomId: ROOM_ID }, { ...occurrence(K1), roomId: ROOM_ID }],
      handlers: {
        [`GET /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({ roomId: ROOM_ID })),
        [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({})),
      },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(await screen.findByRole('button', { name: 'Event date' }));
    const days = await screen.findAllByRole('button', { name: /December 11th/ });
    await user.click(days[days.length - 1]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Event date' }).textContent).toContain('Fri, Dec 11'));

    await waitFor(() => {
      const availability = calls.filter((c) => c.path === '/v1/calendar/rooms/availability');
      expect(availability[availability.length - 1]?.body).toMatchObject({
        startLocal: '2026-12-07T10:00:00', timeZone: 'UTC', rrule: 'FREQ=WEEKLY;BYDAY=MO,FR;COUNT=6', editScope: 'all', excludeEventId: MASTER,
      });
    });

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /All events/ }));
    await waitFor(() => expect(writes(calls, 'PATCH').length).toBe(1));
    const patch = writes(calls, 'PATCH')[0];
    expect(patch.body).toMatchObject({ editScope: 'all', startLocal: '2026-12-07T10:00:00', rrule: 'FREQ=WEEKLY;BYDAY=MO,FR;COUNT=6' });
    const availability = calls.filter((c) => c.path === '/v1/calendar/rooms/availability');
    const checked = availability[availability.length - 1].body as Record<string, unknown>;
    expect(checked.startLocal).toBe((patch.body as Record<string, unknown>).startLocal);
  });

  const MONTHLY_ORDINAL = 'FREQ=MONTHLY;BYDAY=2MO;COUNT=3';
  const MK = '2027-01-11T10:00:00.000Z';
  const monthlyOrdinalRow = () =>
    eventRow({ seriesId: MASTER, rrule: MONTHLY_ORDINAL, startAt: MK, endAt: '2027-01-11T11:00:00.000Z', startLocal: '2027-01-11T10:00:00', recurrenceInstanceStart: MK });
  const monthlyOrdinalMaster = () => ({ ...monthlyOrdinalRow(), seriesId: null, recurrenceInstanceStart: null });

  async function openMonthlyOrdinalMovedToTuesday(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByText('Platform standup'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByLabelText('Title');
    await user.click(screen.getByRole('button', { name: 'Event date' }));
    const days = await screen.findAllByRole('button', { name: /January 12th/ });
    await user.click(days[days.length - 1]);
    expect(await screen.findByText('Tue, Jan 12, 2027')).toBeTruthy();
    // The repeat control was not touched, so the moved date must not block the save.
    expectAbsent(screen.queryByText(/cannot move/));
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
  }

  function monthlyOrdinalSetup() {
    act(() => useCalendarUiStore.setState({ selectedDate: '2027-01-11' }));
    return setupRecurrence({
      events: [monthlyOrdinalRow()],
      handlers: {
        [`GET /v1/calendar/events/${MASTER}`]: () => Response.json(monthlyOrdinalMaster()),
        [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(monthlyOrdinalMaster()),
      },
    });
  }

  it('monthly 2MO moved to Tuesday: an untouched repeat still saves "This event"', async () => {
    const { calls } = await monthlyOrdinalSetup();
    const user = userEvent.setup();
    await openMonthlyOrdinalMovedToTuesday(user);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /This event/ }));

    await waitFor(() => expect(writes(calls, 'PATCH').length).toBe(1));
    const patch = writes(calls, 'PATCH')[0];
    expect(patch.body).toMatchObject({ editScope: 'this', instanceStart: MK, startLocal: '2027-01-12T10:00:00' });
    expect(patch.body).not.toHaveProperty('rrule');
  });

  it('monthly 2MO moved to Tuesday: "All events" shows the cannot-move message and sends nothing', async () => {
    const { calls } = await monthlyOrdinalSetup();
    const user = userEvent.setup();
    await openMonthlyOrdinalMovedToTuesday(user);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /All events/ }));

    expect(await screen.findByText(/cannot move/)).toBeTruthy();
    expect(writes(calls, 'PATCH')).toEqual([]);
  });

  it('monthly 2MO moved to Tuesday: "This and following events" shows the cannot-move message', async () => {
    const { calls } = await monthlyOrdinalSetup();
    const user = userEvent.setup();
    await openMonthlyOrdinalMovedToTuesday(user);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /This and following events/ }));

    expect(await screen.findByText(/cannot move/)).toBeTruthy();
    expect(writes(calls, 'PATCH')).toEqual([]);
  });

  it('moving a Monday series to Tuesday with "All events" moves the rule and keeps the count', async () => {
    const { calls } = await setupRecurrence({
      events: mondaySeriesEvents(),
      handlers: {
        [`GET /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({ rrule: MONDAY_RULE })),
        [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({ rrule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=6' })),
      },
    });
    const user = userEvent.setup();
    // Before the move the series has 6 Monday occurrences; the preview says so.
    await user.click((await screen.findAllByText('Platform standup'))[0]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(await screen.findByText('Next occurrences (6 in total)')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Event date' }));
    const days = await screen.findAllByRole('button', { name: /December 8th/ });
    await user.click(days[days.length - 1]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Event date' }).textContent).toContain('Tue, Dec 8'));

    // The repeat control was not touched, but its chips and preview now show the Tuesday rule.
    expect(screen.getByRole('button', { name: 'Tue' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Mon' }).getAttribute('aria-pressed')).toBe('false');
    expect(await screen.findByText('Next occurrences (6 in total)')).toBeTruthy();
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)[0]).toBe('Tue, Dec 8 · 10:00');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /All events/ }));
    await waitFor(() => expect(writes(calls, 'PATCH').length).toBe(1));
    expect(writes(calls, 'PATCH')[0].body).toMatchObject({
      editScope: 'all',
      startLocal: '2026-12-08T10:00:00',
      rrule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=6',
    });
    expect(writes(calls, 'PATCH')[0].body).not.toHaveProperty('instanceStart');
  });

  it('moving a Monday series to Tuesday with "This and following events" moves the rule and keeps the count', async () => {
    const { calls } = await setupRecurrence({
      events: mondaySeriesEvents(),
      handlers: {
        [`GET /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({ rrule: MONDAY_RULE })),
        [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({ rrule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=6' })),
      },
    });
    const user = userEvent.setup();
    await openMondaySeriesEdit(user);

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /This and following events/ }));
    await waitFor(() => expect(writes(calls, 'PATCH').length).toBe(1));
    expect(writes(calls, 'PATCH')[0].body).toMatchObject({
      editScope: 'following',
      instanceStart: K0,
      startLocal: '2026-12-08T10:00:00',
      rrule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=6',
    });
  });

  it('a server /rrule error is shown next to the repeat control and the form stays open', async () => {
    await setupRecurrence({
      events: mondaySeriesEvents(),
      handlers: {
        [`GET /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({ rrule: MONDAY_RULE })),
        [`PATCH /v1/calendar/events/${MASTER}`]: () =>
          envelope(400, 'invalid_request', {
            message: 'The first occurrence must fall on one of the repeat days.',
            errors: [
              { field: '/rrule', code: 'start_not_in_rule', message: 'The first occurrence must fall on one of the repeat days.' },
            ],
          }),
      },
    });
    const user = userEvent.setup();
    await openMondaySeriesEdit(user);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /All events/ }));

    expect(await screen.findByText('The first occurrence must fall on one of the repeat days.')).toBeTruthy();
    expect(screen.getByLabelText('Title')).toBeTruthy();
  });

  it('a /rrule error with no repeat control in the form shows as the general error', async () => {
    await setupRecurrence({
      events: [
        eventRow({
          id: EXCEPTION,
          seriesId: MASTER,
          rrule: null,
          recurrenceInstanceStart: K1,
          startAt: '2026-12-09T10:00:00.000Z',
          endAt: '2026-12-09T11:00:00.000Z',
          startLocal: '2026-12-09T10:00:00',
        }),
      ],
      handlers: {
        [`PATCH /v1/calendar/events/${EXCEPTION}`]: () =>
          envelope(400, 'invalid_request', {
            message: 'The repeat pattern is not valid.',
            errors: [{ field: '/rrule', code: 'invalid_format', message: 'The repeat pattern is not valid.' }],
          }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Platform standup'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    expectAbsent(screen.queryByRole('combobox', { name: 'Repeat' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /This event/ }));

    expect(await screen.findByText('The repeat pattern is not valid.')).toBeTruthy();
    expect(screen.getByLabelText('Title')).toBeTruthy();
  });

  it('two server errors without a visible control are both shown', async () => {
    await setupRecurrence({
      events: [
        eventRow({
          id: EXCEPTION,
          seriesId: MASTER,
          rrule: null,
          recurrenceInstanceStart: K1,
          startAt: '2026-12-09T10:00:00.000Z',
          endAt: '2026-12-09T11:00:00.000Z',
          startLocal: '2026-12-09T10:00:00',
        }),
      ],
      handlers: {
        [`PATCH /v1/calendar/events/${EXCEPTION}`]: () =>
          envelope(400, 'invalid_request', {
            message: 'The repeat pattern is not valid.',
            errors: [
              { field: '/rrule', code: 'invalid_format', message: 'The repeat pattern is not valid.' },
              { field: '/reminderMinutes', code: 'out_of_range', message: 'The reminder is not valid.' },
            ],
          }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Platform standup'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /This event/ }));

    expect(await screen.findByText('The repeat pattern is not valid. The reminder is not valid.')).toBeTruthy();
    expect(screen.getByLabelText('Title')).toBeTruthy();
  });

  it('"All events" with a master that carries no start shows why nothing was sent', async () => {
    const { calls } = await setupRecurrence({
      events: [occurrence(K0), occurrence(K1)],
      handlers: {
        [`GET /v1/calendar/events/${MASTER}`]: () => Response.json(eventRow({ startLocal: null, timeZone: null, durationMinutes: null })),
      },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /All events/ }));

    expect(await screen.findByText('The series could not be loaded. Try again.')).toBeTruthy();
    expect(writes(calls, 'PATCH')).toEqual([]);
  });
});
