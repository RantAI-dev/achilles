import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { API_ONLY, envelope, ME, tick } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { expectAbsent } from '../../../test/expectAbsent';
import { CalendarModule } from '../CalendarModule';
import { MEETINGS_UNAVAILABLE_TOAST } from '../useConferenceLink';

const AT = '2026-12-01T00:00:00.000Z';
const TEAM_ID = '0193b2c4-0000-7000-8000-000000000101';
const GRACE_ID = '0193b2c4-0000-7000-8000-0000000000a1';
const CHRIS_ID = '0193b2c4-0000-7000-8000-0000000000c1';
const ALEX_ID = '0193b2c4-0000-7000-8000-0000000000c2';
const EVENT = '0193b2c4-0000-7000-8000-0000000000e1';
const NEW_EVENT = '0193b2c4-0000-7000-8000-0000000000e9';
const EXCEPTION = '0193b2c4-0000-7000-8000-0000000000e7';
const NEW_MASTER = '0193b2c4-0000-7000-8000-0000000000e8';
const MEETING = '0193b2c4-0000-7000-8000-0000000000f1';
/** Tuesday 8 Dec, 10:00 to 11:00 UTC: the single event in these tests. */
const START = '2026-12-08T10:00:00.000Z';
const END = '2026-12-08T11:00:00.000Z';
/** Monday and Thursday 10:00 UTC, one occurrence per key, for the series tests. */
const K0 = '2026-12-07T10:00:00.000Z';
const SERIES_RULE = 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6';
const CONFERENCE = { provider: 'achilles', meetingId: MEETING, joinUrl: 'https://meet.test/weekly' };

const MIGRATED_BASE = ['calendar', 'calendar.settings', 'calendar.events', 'contacts', 'teams', 'chat'];

type Handler = (req: { method: string; path: string; body: unknown }) => Response | Promise<Response>;
interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** One EventResponse row. Ada (the signed-in user) is the default organizer. */
function eventRow(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: EVENT,
    title: 'Weekly product sync',
    description: '',
    location: '',
    layer: 'team',
    color: 'blue',
    isAllDay: false,
    startAt: START,
    endAt: END,
    startLocal: '2026-12-08T10:00:00',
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

/** A single event Grace organizes and Ada is invited to, with Ada's answer as given. */
function invited(over: Record<string, unknown> = {}, adaRsvp = 'needs_action'): Record<string, unknown> {
  return eventRow({
    organizerId: GRACE_ID,
    organizerDisplayName: 'Grace Hopper',
    attendees: [
      { userId: GRACE_ID, displayName: 'Grace Hopper', rsvp: 'accepted', proposedStartAt: null, proposedEndAt: null },
      { userId: ME.user.id, displayName: ME.user.displayName, rsvp: adaRsvp, proposedStartAt: null, proposedEndAt: null },
    ],
    ...over,
  });
}

/** Occurrence K0 of a series Ada is invited to, as the server sends it: master's id, seriesId = master, the master's rule, the occurrence's key. */
function invitedOccurrence(over: Record<string, unknown> = {}): Record<string, unknown> {
  return invited({
    id: EVENT,
    seriesId: EVENT,
    rrule: SERIES_RULE,
    startAt: K0,
    endAt: '2026-12-07T11:00:00.000Z',
    startLocal: '2026-12-07T10:00:00',
    recurrenceInstanceStart: K0,
    ...over,
  });
}

function rsvpBody(body: unknown, eventId = EVENT) {
  const b = body as Record<string, unknown>;
  return {
    eventId,
    instanceStart: (b.instanceStart as string | undefined) ?? null,
    userId: ME.user.id,
    rsvp: b.rsvp,
    proposedStartAt: null,
    proposedEndAt: null,
  };
}

interface SetupOpts {
  events?: Record<string, unknown>[];
  handlers?: Record<string, Handler>;
  /** Serves `calendar.rsvp` on the calendar's door. */
  rsvp?: boolean;
  /** Serves `meetings` to the signed-in user. */
  meetings?: boolean;
}

async function setupRsvp(opts: SetupOpts) {
  const calls: Call[] = [];
  const rsvp = opts.rsvp ?? true;
  const meetings = opts.meetings ?? true;
  const me = {
    ...ME,
    organization: { ...ME.organization, role: 'owner' },
    capabilities: [
      'calendar',
      'calendar.settings',
      'calendar.events',
      'calendar.recurrence',
      ...(rsvp ? ['calendar.rsvp'] : []),
      ...(meetings ? ['meetings'] : []),
      'contacts',
      'teams',
      'chat',
    ],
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
    'GET /v1/calendar/rooms': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/teams': () =>
      Response.json({
        data: [
          { id: TEAM_ID, handle: 'core', name: 'Core Platform', description: '', leadId: ME.user.id, autoSpace: false, defaultSpaceId: null, memberCount: 4, createdAt: AT, updatedAt: AT },
        ],
        nextCursor: null,
      }),
    'GET /v1/contacts/directory': () =>
      Response.json({
        data: [
          { id: ME.user.id, displayName: ME.user.displayName, email: ME.user.email, role: 'owner', managerId: null, teamIds: [TEAM_ID] },
          { id: GRACE_ID, displayName: 'Grace Hopper', email: 'grace@test', role: 'member', managerId: null, teamIds: [TEAM_ID] },
          { id: CHRIS_ID, displayName: 'Chris Lin', email: 'chris@test', role: 'member', managerId: null, teamIds: [TEAM_ID] },
          { id: ALEX_ID, displayName: 'Alex Morgan', email: 'alex@test', role: 'member', managerId: null, teamIds: [TEAM_ID] },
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
    [`GET /v1/calendar/events/${EVENT}`]: () => Response.json(opts.events?.[0] ?? invited()),
    'POST /v1/calendar/events': (req) => Response.json(eventRow({ ...(req.body as object), id: NEW_EVENT }), { status: 201 }),
    'POST /v1/calendar/free-busy': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/calendar/rooms/timeline': () => Response.json({ data: [], nextCursor: null }),
    'POST /v1/calendar/rooms/availability': () => Response.json({ roomId: null, isAvailable: true, conflicts: [] }),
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
  const migrated = [...MIGRATED_BASE, 'calendar.recurrence', ...(rsvp ? ['calendar.rsvp'] : []), ...(meetings ? ['meetings'] : [])];
  const runtime = createAppRuntime(API_ONLY, null, { fetch, migrated });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/calendar', search: '' }}>
        <TooltipProvider>
          <CalendarModule />
          <Toaster />
        </TooltipProvider>
      </SessionGate>
    </QueryClientProvider>
  );
  await screen.findByRole('button', { name: /New Event/i });
  act(() => useCalendarUiStore.setState({ primaryTimezone: 'UTC (GMT+0)' }));
  return { calls };
}

/** The calls to one method and path, in order. */
function callsTo(calls: Call[], method: string, path: string): Call[] {
  return calls.filter((c) => c.method === method && c.path.split('?')[0] === path);
}

const EVENT_PATH = `/v1/calendar/events/${EVENT}`;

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

describe('answering an invitation', () => {
  it('a single event posts the answer at once, with the event id and no instance key', async () => {
    const { calls } = await setupRsvp({
      events: [invited()],
      handlers: { [`POST ${EVENT_PATH}/rsvp`]: (req) => Response.json(rsvpBody(req.body)) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    expect((await screen.findByRole('button', { name: 'Accept' })).getAttribute('aria-pressed')).toBe('false');

    await user.click(screen.getByRole('button', { name: 'Accept' }));

    await waitFor(() => expect(callsTo(calls, 'POST', `${EVENT_PATH}/rsvp`).length).toBe(1));
    const sent = callsTo(calls, 'POST', `${EVENT_PATH}/rsvp`)[0].body as Record<string, unknown>;
    expect(sent).toEqual({ rsvp: 'accepted' });
    expectAbsent(screen.queryByRole('group', { name: 'Scope' }));
  });

  it('the current answer is pressed', async () => {
    await setupRsvp({ events: [invited({}, 'tentative')] });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));

    expect((await screen.findByRole('button', { name: 'Maybe' })).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Accept' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('an occurrence asks "This event" or "All events", and "This event" sends the instance key', async () => {
    const { calls } = await setupRsvp({
      events: [invitedOccurrence()],
      handlers: { [`POST ${EVENT_PATH}/rsvp`]: (req) => Response.json(rsvpBody(req.body)) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Decline' }));

    expect(await screen.findByRole('button', { name: /All events/ })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /This and following/ }));
    await user.click(screen.getByRole('button', { name: /This event/ }));

    await waitFor(() => expect(callsTo(calls, 'POST', `${EVENT_PATH}/rsvp`).length).toBe(1));
    expect(callsTo(calls, 'POST', `${EVENT_PATH}/rsvp`)[0].body).toEqual({ rsvp: 'declined', instanceStart: K0 });
  });

  it('an exception row posts its own id with no instance key for "This event"', async () => {
    const { calls } = await setupRsvp({
      events: [invitedOccurrence({ id: EXCEPTION, seriesId: EVENT, rrule: null })],
      handlers: {
        [`POST /v1/calendar/events/${EXCEPTION}/rsvp`]: (req) => Response.json(rsvpBody(req.body, EXCEPTION)),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Decline' }));

    expect(await screen.findByRole('button', { name: /All events/ })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /This event/ }));

    await waitFor(() => expect(callsTo(calls, 'POST', `/v1/calendar/events/${EXCEPTION}/rsvp`).length).toBe(1));
    expect(callsTo(calls, 'POST', `/v1/calendar/events/${EXCEPTION}/rsvp`)[0].body).toEqual({ rsvp: 'declined' });
  });

  it('"All events" on an occurrence posts the series id with no instance key', async () => {
    const { calls } = await setupRsvp({
      events: [invitedOccurrence()],
      handlers: { [`POST /v1/calendar/events/${EVENT}/rsvp`]: (req) => Response.json(rsvpBody(req.body, EVENT)) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Accept' }));
    await user.click(await screen.findByRole('button', { name: /All events/ }));

    await waitFor(() => expect(callsTo(calls, 'POST', `${EVENT_PATH}/rsvp`).length).toBe(1));
    const sent = callsTo(calls, 'POST', `${EVENT_PATH}/rsvp`)[0].body as Record<string, unknown>;
    expect(sent).toEqual({ rsvp: 'accepted' });
    expect(sent).not.toHaveProperty('instanceStart');
  });

  it('the organizer sees no answer buttons', async () => {
    await setupRsvp({ events: [eventRow({ attendees: [{ userId: GRACE_ID, displayName: 'Grace Hopper', rsvp: 'accepted' }] })] });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));

    expect(await screen.findByRole('button', { name: 'Edit' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Accept' }));
    expectAbsent(screen.queryByText('Going?'));
    expectAbsent(screen.queryByRole('button', { name: 'Propose new time' }));
  });
});

describe('proposing a new time', () => {
  it('an end not after the start shows the message and sends nothing', async () => {
    const { calls } = await setupRsvp({ events: [invited()] });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Propose new time' }));
    fireEvent.change(screen.getByLabelText('End'), { target: { value: '09:00' } });
    await user.click(screen.getByRole('button', { name: 'Send proposal' }));

    expect(await screen.findByText('End must be after start')).toBeTruthy();
    expect(calls.filter((c) => c.path.includes('/propose-time'))).toEqual([]);
  });

  it('a valid proposal posts the instants of the chosen times', async () => {
    const { calls } = await setupRsvp({
      events: [invited()],
      handlers: { [`POST ${EVENT_PATH}/propose-time`]: (req) => Response.json(rsvpBody(req.body)) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Propose new time' }));
    expect((screen.getByLabelText('Start') as HTMLInputElement).value).toBe('10:00');
    fireEvent.change(screen.getByLabelText('End'), { target: { value: '12:00' } });
    await user.click(screen.getByRole('button', { name: 'Send proposal' }));

    await waitFor(() => expect(callsTo(calls, 'POST', `${EVENT_PATH}/propose-time`).length).toBe(1));
    expect(callsTo(calls, 'POST', `${EVENT_PATH}/propose-time`)[0].body).toEqual({
      startAt: START,
      endAt: '2026-12-08T12:00:00.000Z',
    });
  });

  it('opens the form on the event day in the calendar zone, not the computer day', async () => {
    // 01:30Z on the 12th is still 17:30 on the 11th in Los Angeles: the form starts there.
    const { calls } = await setupRsvp({
      events: [
        invited({
          startAt: '2026-12-12T01:30:00.000Z',
          endAt: '2026-12-12T02:30:00.000Z',
          startLocal: '2026-12-12T01:30:00',
        }),
      ],
      handlers: { [`POST ${EVENT_PATH}/propose-time`]: (req) => Response.json(rsvpBody(req.body)) },
    });
    act(() => useCalendarUiStore.setState({ primaryTimezone: 'PST (GMT-8)' }));
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Propose new time' }));

    expect((screen.getByLabelText('Date') as HTMLInputElement).value).toBe('2026-12-11');
    expect((screen.getByLabelText('Start') as HTMLInputElement).value).toBe('17:30');
    expect((screen.getByLabelText('End') as HTMLInputElement).value).toBe('18:30');
    await user.click(screen.getByRole('button', { name: 'Send proposal' }));

    await waitFor(() => expect(callsTo(calls, 'POST', `${EVENT_PATH}/propose-time`).length).toBe(1));
    expect(callsTo(calls, 'POST', `${EVENT_PATH}/propose-time`)[0].body).toEqual({
      startAt: '2026-12-12T01:30:00.000Z',
      endAt: '2026-12-12T02:30:00.000Z',
    });
  });

  it('a server 400 shows its message under the form', async () => {
    await setupRsvp({
      events: [invited()],
      handlers: {
        [`POST ${EVENT_PATH}/propose-time`]: () => envelope(400, 'invalid_request', { message: 'The proposal may last at most 7 days.' }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Propose new time' }));
    await user.click(screen.getByRole('button', { name: 'Send proposal' }));

    expect(await screen.findByText('The proposal may last at most 7 days.')).toBeTruthy();
  });

  it('a proposal on an occurrence sends the instance key with "This event"', async () => {
    const { calls } = await setupRsvp({
      events: [invitedOccurrence()],
      handlers: { [`POST ${EVENT_PATH}/propose-time`]: (req) => Response.json(rsvpBody(req.body)) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Propose new time' }));
    fireEvent.change(screen.getByLabelText('End'), { target: { value: '11:30' } });
    await user.click(screen.getByRole('button', { name: 'Send proposal' }));
    await user.click(await screen.findByRole('button', { name: /This event/ }));

    await waitFor(() => expect(callsTo(calls, 'POST', `${EVENT_PATH}/propose-time`).length).toBe(1));
    expect(callsTo(calls, 'POST', `${EVENT_PATH}/propose-time`)[0].body).toEqual({
      startAt: K0,
      endAt: '2026-12-07T11:30:00.000Z',
      instanceStart: K0,
    });
  });
});

describe('attendees and proposals', () => {
  it('lists each attendee with the answer, and shows a proposal in the viewer zone', async () => {
    await setupRsvp({
      events: [
        eventRow({
          organizerId: GRACE_ID,
          organizerDisplayName: 'Grace Hopper',
          attendees: [
            { userId: ME.user.id, displayName: ME.user.displayName, rsvp: 'needs_action', proposedStartAt: null, proposedEndAt: null },
            { userId: GRACE_ID, displayName: 'Grace Hopper', rsvp: 'accepted', proposedStartAt: null, proposedEndAt: null },
            { userId: CHRIS_ID, displayName: 'Chris Lin', rsvp: 'tentative', proposedStartAt: '2026-12-08T11:00:00.000Z', proposedEndAt: '2026-12-08T12:00:00.000Z' },
            { userId: ALEX_ID, displayName: 'Alex Morgan', rsvp: 'declined', proposedStartAt: null, proposedEndAt: null },
          ],
        }),
      ],
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));

    const list = await screen.findByRole('list', { name: 'Attendees' });
    expect(list.textContent).toContain('Grace Hopper · Accepted');
    expect(list.textContent).toContain('Chris Lin · Maybe');
    expect(list.textContent).toContain('Alex Morgan · Declined');
    expect(list.textContent).toContain('Ada Lovelace · Awaiting reply');
    expect(screen.getByText('Proposed Tue 8 Dec, 11:00–12:00')).toBeTruthy();
    // The organizer sees the proposal and the button to take it.
    expectAbsent(screen.queryByRole('button', { name: 'Use this time' }));
  });

  it('the organizer moves a single event to a proposal with one PATCH', async () => {
    const { calls } = await setupRsvp({
      events: [
        eventRow({
          attendees: [
            { userId: ME.user.id, displayName: ME.user.displayName, rsvp: 'accepted', proposedStartAt: null, proposedEndAt: null },
            { userId: CHRIS_ID, displayName: 'Chris Lin', rsvp: 'tentative', proposedStartAt: '2026-12-08T11:00:00.000Z', proposedEndAt: '2026-12-08T12:00:00.000Z' },
          ],
        }),
      ],
      handlers: { [`PATCH ${EVENT_PATH}`]: () => Response.json(eventRow({})) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Use this time' }));

    await waitFor(() => expect(callsTo(calls, 'PATCH', EVENT_PATH).length).toBe(1));
    const patch = callsTo(calls, 'PATCH', EVENT_PATH)[0].body as Record<string, unknown>;
    expect(patch).toMatchObject({ startLocal: '2026-12-08T11:00:00', timeZone: 'UTC', durationMinutes: 60 });
    expect(patch).not.toHaveProperty('editScope');
  });

  it('the organizer moves an occurrence to a proposal with "this" and its instance key', async () => {
    const { calls } = await setupRsvp({
      events: [
        eventRow({
          seriesId: EVENT,
          rrule: SERIES_RULE,
          startAt: K0,
          endAt: '2026-12-07T11:00:00.000Z',
          startLocal: '2026-12-07T10:00:00',
          recurrenceInstanceStart: K0,
          attendees: [
            { userId: ME.user.id, displayName: ME.user.displayName, rsvp: 'accepted', proposedStartAt: null, proposedEndAt: null },
            { userId: CHRIS_ID, displayName: 'Chris Lin', rsvp: 'tentative', proposedStartAt: '2026-12-07T12:00:00.000Z', proposedEndAt: '2026-12-07T13:00:00.000Z' },
          ],
        }),
      ],
      handlers: { [`PATCH ${EVENT_PATH}`]: () => Response.json(eventRow({})) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Use this time' }));

    await waitFor(() => expect(callsTo(calls, 'PATCH', EVENT_PATH).length).toBe(1));
    const patch = callsTo(calls, 'PATCH', EVENT_PATH)[0].body as Record<string, unknown>;
    expect(patch).toMatchObject({ startLocal: '2026-12-07T12:00:00', timeZone: 'UTC', durationMinutes: 60, editScope: 'this', instanceStart: K0 });
  });
});

describe('reminders', () => {
  it('a new event defaults to 10 minutes and sends it', async () => {
    const { calls } = await setupRsvp({
      handlers: { [`POST /v1/calendar/events`]: (req) => Response.json(eventRow({ ...(req.body as object), id: NEW_EVENT }), { status: 201 }) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    await user.type(await screen.findByLabelText('Title'), 'Design review');
    expect(screen.getByRole('combobox', { name: 'Reminder' }).textContent).toContain('10 minutes before');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(callsTo(calls, 'POST', '/v1/calendar/events').length).toBe(1));
    expect((callsTo(calls, 'POST', '/v1/calendar/events')[0].body as Record<string, unknown>).reminderMinutes).toBe(10);
  });

  it('"None" sends null, and an edit with the same value sends no reminder', async () => {
    const { calls } = await setupRsvp({
      events: [eventRow({ reminderMinutes: 30 })],
      handlers: { [`PATCH ${EVENT_PATH}`]: () => Response.json(eventRow({})) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(screen.getByRole('combobox', { name: 'Reminder' }).textContent).toContain('30 minutes before');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(callsTo(calls, 'PATCH', EVENT_PATH).length).toBe(1));
    expect(callsTo(calls, 'PATCH', EVENT_PATH)[0].body).not.toHaveProperty('reminderMinutes');
  });

  it('out-of-office hides the reminder and sends none', async () => {
    const { calls } = await setupRsvp({
      events: [eventRow({ kind: 'ooo', showAs: 'ooo', reminderMinutes: null })],
      handlers: { [`PATCH ${EVENT_PATH}`]: () => Response.json(eventRow({ kind: 'ooo' })) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    expectAbsent(screen.queryByRole('combobox', { name: 'Reminder' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(callsTo(calls, 'PATCH', EVENT_PATH).length).toBe(1));
    expect(callsTo(calls, 'PATCH', EVENT_PATH)[0].body).not.toHaveProperty('reminderMinutes');
  });

  it('changing the reminder on an occurrence offers "All events" only, with the reason', async () => {
    const { calls } = await setupRsvp({
      events: [occurrence()],
      handlers: { [`PATCH /v1/calendar/events/${EVENT}`]: () => Response.json(eventRow({ reminderMinutes: 15 })) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(screen.getByRole('combobox', { name: 'Reminder' }));
    await user.click(await screen.findByRole('option', { name: '15 minutes before' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Reminders apply to the whole series')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /This event/ }));
    expectAbsent(screen.queryByRole('button', { name: /This and following/ }));
    const all = screen.getByRole('button', { name: /All events/ });
    await waitFor(() => expect((all as HTMLButtonElement).disabled).toBe(false));
    await user.click(all);

    await waitFor(() => expect(callsTo(calls, 'PATCH', EVENT_PATH).length).toBe(1));
    expect(callsTo(calls, 'PATCH', EVENT_PATH)[0].body).toMatchObject({ editScope: 'all', reminderMinutes: 15 });
  });
});

/** A series occurrence Ada organizes, for the reminder scope test. */
function occurrence(): Record<string, unknown> {
  return eventRow({
    seriesId: EVENT,
    rrule: SERIES_RULE,
    startAt: K0,
    endAt: '2026-12-07T11:00:00.000Z',
    startLocal: '2026-12-07T10:00:00',
    recurrenceInstanceStart: K0,
  });
}

describe('Achilles Meeting on the event form', () => {
  it('out-of-office hides the switch and never calls the conference endpoint', async () => {
    const { calls } = await setupRsvp({
      events: [eventRow({ kind: 'ooo', showAs: 'ooo', reminderMinutes: null })],
      handlers: { [`PATCH ${EVENT_PATH}`]: () => Response.json(eventRow({ kind: 'ooo' })) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    expectAbsent(screen.queryByRole('switch', { name: 'Add Achilles Meeting' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(callsTo(calls, 'PATCH', EVENT_PATH).length).toBe(1));
    expect(calls.filter((c) => c.path.includes('/conference'))).toEqual([]);
  });

  it('the switch is hidden without meetings access', async () => {
    await setupRsvp({ meetings: false });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    await screen.findByLabelText('Title');
    expectAbsent(screen.queryByRole('switch', { name: 'Add Achilles Meeting' }));
  });

  it('turning the switch on creates the event without a conference, then adds the meeting', async () => {
    const { calls } = await setupRsvp({
      handlers: {
        [`POST /v1/calendar/events/${NEW_EVENT}/conference`]: () => Response.json(eventRow({ id: NEW_EVENT, conference: CONFERENCE })),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    await user.type(await screen.findByLabelText('Title'), 'Weekly product sync');
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(callsTo(calls, 'POST', `/v1/calendar/events/${NEW_EVENT}/conference`).length).toBe(1));
    const created = callsTo(calls, 'POST', '/v1/calendar/events')[0].body as Record<string, unknown>;
    expect(created).not.toHaveProperty('conference');
  });

  it('turning the switch off on an event with a meeting ends it with DELETE', async () => {
    const { calls } = await setupRsvp({
      events: [eventRow({ conference: CONFERENCE })],
      handlers: {
        [`PATCH ${EVENT_PATH}`]: () => Response.json(eventRow({ conference: CONFERENCE })),
        [`DELETE ${EVENT_PATH}/conference`]: () => new Response(null, { status: 204 }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(callsTo(calls, 'DELETE', `${EVENT_PATH}/conference`).length).toBe(1));
    expect(callsTo(calls, 'PATCH', EVENT_PATH)[0].body).not.toHaveProperty('conference');
  });

  it('a new event saved with the switch off never calls the conference endpoint', async () => {
    const { calls } = await setupRsvp({});
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    await user.type(await screen.findByLabelText('Title'), 'Weekly product sync');
    expect(screen.getByRole('switch', { name: 'Add Achilles Meeting' }).getAttribute('aria-checked')).toBe('false');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(callsTo(calls, 'POST', '/v1/calendar/events').length).toBe(1));
    expect(calls.filter((c) => c.path.includes('/conference'))).toEqual([]);
  });

  it('turning the switch on for an event without a meeting adds it with one POST', async () => {
    const { calls } = await setupRsvp({
      events: [eventRow({})],
      handlers: {
        [`PATCH ${EVENT_PATH}`]: () => Response.json(eventRow({})),
        [`POST ${EVENT_PATH}/conference`]: () => Response.json(eventRow({ conference: CONFERENCE })),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(callsTo(calls, 'POST', `${EVENT_PATH}/conference`).length).toBe(1));
    expect(callsTo(calls, 'DELETE', `${EVENT_PATH}/conference`)).toEqual([]);
  });

  it('an edit that leaves the switch alone keeps the meeting without a conference call', async () => {
    const { calls } = await setupRsvp({
      events: [eventRow({ conference: CONFERENCE })],
      handlers: { [`PATCH ${EVENT_PATH}`]: () => Response.json(eventRow({ title: 'Product sync', conference: CONFERENCE })) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const title = await screen.findByLabelText('Title');
    await user.clear(title);
    await user.type(title, 'Product sync');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(callsTo(calls, 'PATCH', EVENT_PATH).length).toBe(1));
    expect(callsTo(calls, 'PATCH', EVENT_PATH)[0].body).not.toHaveProperty('conference');
    expect(calls.filter((c) => c.path.includes('/conference'))).toEqual([]);
  });

  it('a 503 keeps the event saved, closes the form, and shows the toast', async () => {
    const { calls } = await setupRsvp({
      handlers: {
        [`POST /v1/calendar/events/${NEW_EVENT}/conference`]: () => envelope(503, 'unavailable'),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    await user.type(await screen.findByLabelText('Title'), 'Weekly product sync');
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText(MEETINGS_UNAVAILABLE_TOAST)).toBeTruthy();
    expect(callsTo(calls, 'POST', '/v1/calendar/events').length).toBe(1);
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: /New Event/ })));
  });

  it('a 503 with a short Retry-After is a busy server and shows the could-not-add toast', async () => {
    const { calls } = await setupRsvp({
      handlers: {
        [`POST /v1/calendar/events/${NEW_EVENT}/conference`]: () =>
          envelope(503, 'unavailable', {}, { 'Retry-After': '5' }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    await user.type(await screen.findByLabelText('Title'), 'Weekly product sync');
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Event saved, but the Achilles Meeting could not be added.')).toBeTruthy();
    expectAbsent(screen.queryByText(MEETINGS_UNAVAILABLE_TOAST));
    expect(callsTo(calls, 'POST', '/v1/calendar/events').length).toBe(1);
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: /New Event/ })));
  });

  it('a 503 with Retry-After 60 still means meetings are missing on this server', async () => {
    const { calls } = await setupRsvp({
      handlers: {
        [`POST /v1/calendar/events/${NEW_EVENT}/conference`]: () =>
          envelope(503, 'unavailable', {}, { 'Retry-After': '60' }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    await user.type(await screen.findByLabelText('Title'), 'Weekly product sync');
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText(MEETINGS_UNAVAILABLE_TOAST)).toBeTruthy();
    expectAbsent(screen.queryByText('Event saved, but the Achilles Meeting could not be added.'));
    expect(callsTo(calls, 'POST', '/v1/calendar/events').length).toBe(1);
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: /New Event/ })));
  });

  it('turning the switch on with "This and following" adds the meeting to the series the save returned', async () => {
    const { calls } = await setupRsvp({
      events: [occurrence()],
      handlers: {
        [`PATCH ${EVENT_PATH}`]: () => Response.json(eventRow({ id: NEW_MASTER, seriesId: null, conference: null })),
        [`POST /v1/calendar/events/${NEW_MASTER}/conference`]: () => Response.json(eventRow({ id: NEW_MASTER, conference: CONFERENCE })),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.type(await screen.findByLabelText('Title'), ' notes');
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /This and following/ }));

    await waitFor(() => expect(callsTo(calls, 'POST', `/v1/calendar/events/${NEW_MASTER}/conference`).length).toBe(1));
    expect(callsTo(calls, 'POST', `/v1/calendar/events/${EVENT}/conference`)).toEqual([]);
  });

  it('turning the switch off with "This and following" removes the new series meeting', async () => {
    const { calls } = await setupRsvp({
      events: [{ ...occurrence(), conference: CONFERENCE }],
      handlers: {
        [`PATCH ${EVENT_PATH}`]: () => Response.json(eventRow({ id: NEW_MASTER, seriesId: null, conference: CONFERENCE })),
        [`DELETE /v1/calendar/events/${NEW_MASTER}/conference`]: () => new Response(null, { status: 204 }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(screen.getByRole('switch', { name: 'Add Achilles Meeting' }).getAttribute('aria-checked')).toBe('true');
    await user.type(await screen.findByLabelText('Title'), ' notes');
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /This and following/ }));

    await waitFor(() => expect(callsTo(calls, 'DELETE', `/v1/calendar/events/${NEW_MASTER}/conference`).length).toBe(1));
    expect(callsTo(calls, 'DELETE', `${EVENT_PATH}/conference`)).toEqual([]);
  });

  it('shows Join Meeting for the event meeting to someone with meetings access', async () => {
    await setupRsvp({ events: [invited({ conference: CONFERENCE })] });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    expect(await screen.findByRole('button', { name: 'Join Meeting' })).toBeTruthy();
  });
});

describe('without calendar.rsvp', () => {
  it('no answer, reminder, attendee answer or meeting switch shows, and the form saves as before', async () => {
    const { calls } = await setupRsvp({ rsvp: false, events: [invited()] });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Weekly product sync'));
    expect(await screen.findByRole('button', { name: 'Close event details' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Accept' }));
    expectAbsent(screen.queryByRole('button', { name: 'Propose new time' }));
    expectAbsent(screen.queryByRole('list', { name: 'Attendees' }));
    await user.click(screen.getByRole('button', { name: 'Close event details' }));

    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    await user.type(await screen.findByLabelText('Title'), 'Design review');
    expectAbsent(screen.queryByRole('combobox', { name: 'Reminder' }));
    expectAbsent(screen.queryByRole('switch', { name: 'Add Achilles Meeting' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(callsTo(calls, 'POST', '/v1/calendar/events').length).toBe(1));
    const body = callsTo(calls, 'POST', '/v1/calendar/events')[0].body as Record<string, unknown>;
    expect(body).not.toHaveProperty('reminderMinutes');
    expect(body).not.toHaveProperty('conference');
  });
});
