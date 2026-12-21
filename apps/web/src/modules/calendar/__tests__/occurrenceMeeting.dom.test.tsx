import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { API_ONLY, envelope, ME, tick } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { expectAbsent } from '../../../test/expectAbsent';
import { CalendarModule } from '../CalendarModule';

const AT = '2026-12-01T00:00:00.000Z';
const TEAM_ID = '0193b2c4-0000-7000-8000-000000000101';
const EVENT = '0193b2c4-0000-7000-8000-0000000000e1';
const EXCEPTION = '0193b2c4-0000-7000-8000-0000000000e7';
const NEW_MASTER = '0193b2c4-0000-7000-8000-0000000000e8';
const MEETING = '0193b2c4-0000-7000-8000-0000000000f1';
const K0 = '2026-12-07T10:00:00.000Z';
const SERIES_RULE = 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6';
const CONFERENCE = { provider: 'achilles', meetingId: MEETING, joinUrl: 'https://meet.test/weekly' };
// The master's stored object, key order and extra key included: it must travel unchanged.
const MASTER_CONFERENCE = { joinUrl: 'https://meet.test/weekly', meetingId: MEETING, provider: 'achilles', extra: 'kept' };
const EVENT_PATH = `/v1/calendar/events/${EVENT}`;
const EXCEPTION_PATH = `/v1/calendar/events/${EXCEPTION}`;

type Handler = (req: { method: string; path: string; body: unknown }) => Response | Promise<Response>;
interface Call { method: string; path: string; body: unknown }

function eventRow(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: EVENT, title: 'Weekly product sync', description: '', location: '', layer: 'team', color: 'blue',
    isAllDay: false, startAt: K0, endAt: '2026-12-07T11:00:00.000Z', startLocal: '2026-12-07T10:00:00',
    timeZone: 'UTC', durationMinutes: 60, startOn: null, endOn: null,
    organizerId: ME.user.id, organizerDisplayName: ME.user.displayName, roomId: null, teamId: TEAM_ID,
    attendees: [{ userId: ME.user.id, displayName: ME.user.displayName, rsvp: 'accepted' }],
    kind: 'event', showAs: 'busy', visibility: 'default', conference: null, agendaDocId: null,
    rrule: null, seriesId: null, recurrenceInstanceStart: null, reminderMinutes: null,
    cancelledAt: null, createdAt: AT, updatedAt: AT, ...over,
  };
}

/** The series master: its own id, no seriesId, no occurrence key. */
function masterRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return eventRow({ rrule: SERIES_RULE, conference: CONFERENCE, ...over });
}

/** A virtual occurrence of the master, as the list sends it. */
function occurrenceRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return eventRow({ seriesId: EVENT, rrule: SERIES_RULE, recurrenceInstanceStart: K0, conference: CONFERENCE, ...over });
}

/** A moved occurrence: its own id, the master's id as its series. */
function exceptionRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return eventRow({ id: EXCEPTION, seriesId: EVENT, rrule: null, recurrenceInstanceStart: K0, conference: CONFERENCE, ...over });
}

interface SetupOpts {
  listed: Record<string, unknown>;
  masterConference?: unknown;
  /** Serves `calendar.recurrence`; off keeps the plain, unscoped save. */
  recurrence?: boolean;
  masterGet?: Handler;
  handlers?: Record<string, Handler>;
}

async function setup(opts: SetupOpts) {
  const calls: Call[] = [];
  const recurrence = opts.recurrence ?? true;
  const me = {
    ...ME,
    organization: { ...ME.organization, role: 'owner' },
    capabilities: [
      'calendar', 'calendar.settings', 'calendar.events',
      ...(recurrence ? ['calendar.recurrence'] : []),
      'calendar.rsvp', 'meetings', 'contacts', 'teams', 'chat',
    ],
  };
  const defaults: Record<string, Handler> = {
    'GET /v1/auth/me': () => Response.json(me),
    'GET /v1/calendar/settings': () => Response.json({
      defaultTimeZone: 'UTC', weekStartsOn: 'monday',
      workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' }, updatedAt: AT,
    }),
    'GET /v1/calendar/holidays': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/calendar/rooms': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/teams': () => Response.json({
      data: [{ id: TEAM_ID, handle: 'core', name: 'Core Platform', description: '', leadId: ME.user.id, autoSpace: false, defaultSpaceId: null, memberCount: 4, createdAt: AT, updatedAt: AT }],
      nextCursor: null,
    }),
    'GET /v1/contacts/directory': () => Response.json({
      data: [{ id: ME.user.id, displayName: ME.user.displayName, email: ME.user.email, role: 'owner', managerId: null, teamIds: [TEAM_ID] }],
      nextCursor: null,
    }),
    [`GET /v1/teams/${TEAM_ID}/members`]: () => Response.json({
      data: [{ userId: ME.user.id, displayName: ME.user.displayName, role: 'lead', joinedAt: AT }], nextCursor: null,
    }),
    'GET /v1/calendar/events': () => Response.json({ data: [opts.listed], nextCursor: null }),
    [`GET /v1/calendar/events/${EVENT}`]: opts.masterGet ?? (() => Response.json(masterRow({ conference: 'masterConference' in opts ? opts.masterConference : CONFERENCE }))),
    [`POST /v1/calendar/events/${EVENT}/conference`]: () => Response.json(masterRow({})),
    [`POST /v1/calendar/events/${NEW_MASTER}/conference`]: () => Response.json(masterRow({ id: NEW_MASTER })),
    [`DELETE /v1/calendar/events/${EVENT}/conference`]: () => new Response(null, { status: 204 }),
    [`DELETE /v1/calendar/events/${NEW_MASTER}/conference`]: () => new Response(null, { status: 204 }),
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
  const migrated = [
    'calendar', 'calendar.settings', 'calendar.events', 'contacts', 'teams', 'chat',
    ...(recurrence ? ['calendar.recurrence'] : []), 'calendar.rsvp', 'meetings',
  ];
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

function patchesTo(calls: Call[], path: string): Call[] {
  return calls.filter((c) => c.method === 'PATCH' && c.path.split('?')[0] === path);
}

function conferenceCallList(calls: Call[]): string[] {
  return calls
    .filter((c) => c.path.split('?')[0].endsWith('/conference'))
    .map((c) => `${c.method} ${c.path.split('?')[0]}`);
}

function patchBody(calls: Call[], path: string): Record<string, unknown> {
  const found = patchesTo(calls, path);
  expect(found.length).toBe(1);
  return found[0].body as Record<string, unknown>;
}

async function openEdit() {
  const user = userEvent.setup();
  await user.click(await screen.findByText('Weekly product sync'));
  await user.click(await screen.findByRole('button', { name: 'Edit' }));
  await screen.findByLabelText('Title');
  return user;
}

async function saveWithScope(user: ReturnType<typeof userEvent.setup>, scope: RegExp) {
  await user.click(screen.getByRole('button', { name: 'Save Changes' }));
  await user.click(await screen.findByRole('button', { name: scope }));
}

beforeEach(() => {
  useCalendarUiStore.setState({
    selectedDate: '2026-12-07', viewMode: 'week', primaryTimezone: 'UTC (GMT+0)', secondaryTimezone: 'none',
    layers: { personal: true, team: true, rooms: true }, showNonWorkingDays: false,
    createEventModalOpen: false, createEventPrefill: null,
  });
});

afterEach(async () => {
  cleanup();
  await tick(10);
});

describe('one occurrence losing or regaining its meeting', () => {
  it('behaviour 1: "this" off on a virtual occurrence patches conference null and calls nothing else', async () => {
    const { calls } = await setup({
      listed: occurrenceRow({}),
      handlers: { [`PATCH ${EVENT_PATH}`]: () => Response.json(exceptionRow({ conference: null })) },
    });
    const user = await openEdit();
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await saveWithScope(user, /This event/);

    await waitFor(() => expect(patchesTo(calls, EVENT_PATH).length).toBe(1));
    expect(patchBody(calls, EVENT_PATH)).toMatchObject({ editScope: 'this', instanceStart: K0, conference: null });
    expect(conferenceCallList(calls)).toEqual([]);
  });

  it('behaviour 1: "this" off on an exception row patches its own id with conference null', async () => {
    const { calls } = await setup({
      listed: exceptionRow({}),
      handlers: { [`PATCH ${EXCEPTION_PATH}`]: () => Response.json(exceptionRow({ conference: null })) },
    });
    const user = await openEdit();
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await saveWithScope(user, /This event/);

    await waitFor(() => expect(patchesTo(calls, EXCEPTION_PATH).length).toBe(1));
    const body = patchBody(calls, EXCEPTION_PATH);
    expect(body).toMatchObject({ editScope: 'this', conference: null });
    expect(body).not.toHaveProperty('instanceStart');
    expect(patchesTo(calls, EVENT_PATH)).toEqual([]);
    expect(conferenceCallList(calls)).toEqual([]);
  });

  it('behaviour 1: "this" off on an exception row with recurrence off is the plain save with conference null', async () => {
    const { calls } = await setup({
      listed: exceptionRow({}),
      recurrence: false,
      handlers: { [`PATCH ${EXCEPTION_PATH}`]: () => Response.json(exceptionRow({ conference: null })) },
    });
    const user = await openEdit();
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(patchesTo(calls, EXCEPTION_PATH).length).toBe(1));
    const body = patchBody(calls, EXCEPTION_PATH);
    expect(body.conference).toBeNull();
    expect(body).not.toHaveProperty('editScope');
    expect(conferenceCallList(calls)).toEqual([]);
  });

  it('behaviour 2: an untouched switch patches no conference field and calls nothing', async () => {
    const { calls } = await setup({
      listed: occurrenceRow({}),
      handlers: { [`PATCH ${EVENT_PATH}`]: () => Response.json(occurrenceRow({})) },
    });
    const user = await openEdit();
    await saveWithScope(user, /This event/);

    await waitFor(() => expect(patchesTo(calls, EVENT_PATH).length).toBe(1));
    expect(patchBody(calls, EVENT_PATH)).not.toHaveProperty('conference');
    expect(conferenceCallList(calls)).toEqual([]);
  });

  it("behaviour 3: \"this\" on carries the master's stored conference object unchanged", async () => {
    const { calls } = await setup({
      listed: exceptionRow({ conference: null }),
      masterConference: MASTER_CONFERENCE,
      handlers: { [`PATCH ${EXCEPTION_PATH}`]: () => Response.json(exceptionRow({ conference: MASTER_CONFERENCE })) },
    });
    const user = await openEdit();
    expect(screen.getByRole('switch', { name: 'Add Achilles Meeting' }).getAttribute('aria-checked')).toBe('false');
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await saveWithScope(user, /This event/);

    await waitFor(() => expect(patchesTo(calls, EXCEPTION_PATH).length).toBe(1));
    expect(calls.some((c) => c.method === 'GET' && c.path.split('?')[0] === EVENT_PATH)).toBe(true);
    const body = patchBody(calls, EXCEPTION_PATH);
    expect(body).toMatchObject({ editScope: 'this', conference: MASTER_CONFERENCE });
    expect(body).not.toHaveProperty('instanceStart');
    expect(patchesTo(calls, EVENT_PATH)).toEqual([]);
    expect(conferenceCallList(calls)).toEqual([]);
  });

  it('behaviour 3: "this" on for an exception row loads the master and patches its own id (recurrence off)', async () => {
    const { calls } = await setup({
      listed: exceptionRow({ conference: null }),
      recurrence: false,
      masterConference: MASTER_CONFERENCE,
      handlers: { [`PATCH ${EXCEPTION_PATH}`]: () => Response.json(exceptionRow({ conference: MASTER_CONFERENCE })) },
    });
    const user = await openEdit();
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(patchesTo(calls, EXCEPTION_PATH).length).toBe(1));
    expect(calls.some((c) => c.method === 'GET' && c.path.split('?')[0] === EVENT_PATH)).toBe(true);
    const body = patchBody(calls, EXCEPTION_PATH);
    expect(body.conference).toEqual(MASTER_CONFERENCE);
    expect(body).not.toHaveProperty('editScope');
    expect(body).not.toHaveProperty('instanceStart');
    expect(patchesTo(calls, EVENT_PATH)).toEqual([]);
    expect(conferenceCallList(calls)).toEqual([]);
  });

  it('behaviour 4: "this" on without a master link patches no conference, then posts to the occurrence route', async () => {
    const { calls } = await setup({
      listed: occurrenceRow({ conference: null }),
      masterConference: null,
      handlers: {
        [`PATCH ${EVENT_PATH}`]: () => Response.json(exceptionRow({ conference: null })),
        [`POST ${EVENT_PATH}/conference/occurrence`]: () =>
          Response.json(exceptionRow({ conference: { ...CONFERENCE, occurrenceEventId: EXCEPTION } })),
      },
    });
    const user = await openEdit();
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await saveWithScope(user, /This event/);

    await waitFor(() =>
      expect(calls.filter((c) => c.method === 'POST' && c.path.startsWith(`${EVENT_PATH}/conference/occurrence`)).length).toBe(1),
    );
    const occurrenceCall = calls.find((c) => c.method === 'POST' && c.path.startsWith(`${EVENT_PATH}/conference/occurrence`))!;
    expect(new URL(occurrenceCall.path, 'http://test').searchParams.get('instanceStart')).toBe(K0);
    expect(conferenceCallList(calls)).toEqual([]);
    expect(patchBody(calls, EVENT_PATH)).not.toHaveProperty('conference');
    expect(patchBody(calls, EVENT_PATH)).toMatchObject({ editScope: 'this', instanceStart: K0 });
  });
});

describe('split and series scopes', () => {
  it('behaviour 5: "following" off with only the switch changed patches conference null and deletes nothing', async () => {
    const { calls } = await setup({
      listed: occurrenceRow({}),
      handlers: {
        [`PATCH ${EVENT_PATH}`]: () => Response.json(masterRow({ id: NEW_MASTER, seriesId: null, conference: null })),
      },
    });
    const user = await openEdit();
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await saveWithScope(user, /This and following/);

    await waitFor(() => expect(patchesTo(calls, EVENT_PATH).length).toBe(1));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: /Edit Event/ })));
    expect(patchBody(calls, EVENT_PATH)).toMatchObject({ editScope: 'following', instanceStart: K0, conference: null });
    expect(conferenceCallList(calls)).toEqual([]);
  });

  it('behaviour 5: "following" off deletes only the returned linked new series, never the old master', async () => {
    const { calls } = await setup({
      listed: occurrenceRow({}),
      handlers: {
        [`PATCH ${EVENT_PATH}`]: () => Response.json(masterRow({ id: NEW_MASTER, seriesId: null, conference: CONFERENCE })),
      },
    });
    const user = await openEdit();
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await saveWithScope(user, /This and following/);

    await waitFor(() => expect(conferenceCallList(calls)).toEqual([`DELETE /v1/calendar/events/${NEW_MASTER}/conference`]));
    expect(patchBody(calls, EVENT_PATH)).toMatchObject({ editScope: 'following', conference: null });
  });

  it('behaviour 5: "all" off patches without conference, then deletes the master meeting', async () => {
    const { calls } = await setup({
      listed: occurrenceRow({}),
      handlers: { [`PATCH ${EVENT_PATH}`]: () => Response.json(masterRow({})) },
    });
    const user = await openEdit();
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));
    const all = await screen.findByRole('button', { name: /All events/ });
    await waitFor(() => expect((all as HTMLButtonElement).disabled).toBe(false));
    await user.click(all);

    await waitFor(() => expect(conferenceCallList(calls)).toEqual([`DELETE ${EVENT_PATH}/conference`]));
    const body = patchBody(calls, EVENT_PATH);
    expect(body).toMatchObject({ editScope: 'all' });
    expect(body).not.toHaveProperty('conference');
  });
});

describe('when the master link cannot be decided or has moved', () => {
  it('behaviour 6: "this" on while the master is loading refuses with a form error and sends nothing', async () => {
    const { calls } = await setup({
      listed: exceptionRow({ conference: null }),
      masterGet: () => new Promise<Response>(() => {}),
    });
    const user = await openEdit();
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await saveWithScope(user, /This event/);

    expect(await screen.findByText('Loading the series…')).toBeTruthy();
    expect(screen.getByLabelText('Title')).toBeTruthy();
    expect(patchesTo(calls, EVENT_PATH)).toEqual([]);
    expect(patchesTo(calls, EXCEPTION_PATH)).toEqual([]);
    expect(conferenceCallList(calls)).toEqual([]);
  });

  it('behaviour 6: "this" on when the master failed to load refuses with a form error', async () => {
    const { calls } = await setup({
      listed: exceptionRow({ conference: null }),
      masterGet: () => envelope(500, 'internal'),
    });
    const user = await openEdit();
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await saveWithScope(user, /This event/);

    expect(await screen.findByText('The series could not be loaded.')).toBeTruthy();
    expect(patchesTo(calls, EVENT_PATH)).toEqual([]);
    expect(patchesTo(calls, EXCEPTION_PATH)).toEqual([]);
    expect(conferenceCallList(calls)).toEqual([]);
  });

  it('behaviour 6: a 400 on the patch conference field stays open with the server message', async () => {
    const { calls } = await setup({
      listed: exceptionRow({ conference: null }),
      masterConference: MASTER_CONFERENCE,
      handlers: {
        [`PATCH ${EXCEPTION_PATH}`]: () => envelope(400, 'invalid_request', {
          errors: [{ field: '/conference', code: 'invalid', message: 'The series meeting has changed. Reload and try again.' }],
        }),
      },
    });
    const user = await openEdit();
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await saveWithScope(user, /This event/);

    expect(await screen.findByText('The series meeting has changed. Reload and try again.')).toBeTruthy();
    expect(screen.getByLabelText('Title')).toBeTruthy();
    expect(conferenceCallList(calls)).toEqual([]);
  });

  it('behaviour 6: a 400 on the follow-up post stays open with the server message', async () => {
    const { calls } = await setup({
      listed: exceptionRow({ conference: null }),
      masterConference: null,
      handlers: {
        [`PATCH ${EXCEPTION_PATH}`]: () => Response.json(exceptionRow({ conference: null })),
        [`POST ${EVENT_PATH}/conference/occurrence`]: () => envelope(400, 'invalid_request', {
          errors: [{ field: 'eventId', code: 'invalid', message: 'Cannot attach an Achilles meeting to this event.' }],
        }),
      },
    });
    const user = await openEdit();
    await user.click(screen.getByRole('switch', { name: 'Add Achilles Meeting' }));
    await saveWithScope(user, /This event/);

    expect(await screen.findByText('Cannot attach an Achilles meeting to this event.')).toBeTruthy();
    expect(screen.getByLabelText('Title')).toBeTruthy();
    expect(calls.some((c) => c.method === 'POST' && c.path.startsWith(`${EVENT_PATH}/conference/occurrence`))).toBe(true);
    expect(conferenceCallList(calls)).toEqual([]);
  });
});
