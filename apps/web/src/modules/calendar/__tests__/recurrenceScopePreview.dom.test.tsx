import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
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
const MASTER = '0193b2c4-0000-7000-8000-0000000000d1';
const EXCEPTION = '0193b2c4-0000-7000-8000-0000000000d2';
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

async function setupPreview(opts: { events?: Record<string, unknown>[]; handlers?: Record<string, Handler> }) {
  const calls: Call[] = [];
  const me = {
    ...ME,
    organization: { ...ME.organization, role: 'owner' },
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
  const runtime = createAppRuntime(API_ONLY, null, { fetch, migrated: [...MIGRATED_BASE, 'calendar.recurrence'] });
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

function writes(calls: Call[], method: string): Call[] {
  return calls.filter((c) => c.method === method && c.path.startsWith('/v1/calendar/events'));
}

/** The date list tied to one scope button by `aria-describedby`, outside the button's name. */
async function scopeList(button: HTMLElement): Promise<HTMLElement> {
  await waitFor(() => expect(button.getAttribute('aria-describedby')).not.toBeNull());
  const el = document.getElementById(button.getAttribute('aria-describedby') as string);
  expect(el).not.toBeNull();
  return el as HTMLElement;
}

function listItems(el: HTMLElement): string[] {
  return within(el).getAllByRole('listitem').map((li) => li.textContent ?? '');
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

describe('the repeat preview follows the chosen scope', () => {
  it('on Save, "This and following" lists its dates and "All events" lists the series dates', async () => {
    await setupPreview({ events: [occurrence(K0), occurrence(K1), occurrence(K2)] });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const title = await screen.findByLabelText('Title');
    await user.clear(title);
    await user.type(title, 'Platform sync');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    const followingButton = await screen.findByRole('button', { name: /This and following events/ });
    const followingList = await scopeList(followingButton);
    expect(listItems(followingList)).toEqual(['Thu, Dec 10 · 10:00', 'Mon, Dec 14 · 10:00', 'Thu, Dec 17 · 10:00']);
    expect(within(followingList).getByText('5 in total')).toBeTruthy();

    const allList = await scopeList(await screen.findByRole('button', { name: /All events/ }));
    expect(listItems(allList)).toEqual(['Mon, Dec 7 · 10:00', 'Thu, Dec 10 · 10:00', 'Mon, Dec 14 · 10:00']);
    expect(within(allList).getByText('6 in total')).toBeTruthy();

    const thisList = await scopeList(await screen.findByRole('button', { name: /This event/ }));
    expect(listItems(thisList)).toEqual(['Thu, Dec 10 · 10:00']);
  });

  it('an endless rule says it repeats without an end under each scope', async () => {
    await setupPreview({ events: [occurrence(K0), occurrence(K1)] });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByText('Next occurrences (6 in total)');
    await user.click(screen.getByRole('combobox', { name: 'Repeat ends' }));
    await user.click(await screen.findByRole('option', { name: 'Never' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    const followingList = await scopeList(await screen.findByRole('button', { name: /This and following events/ }));
    expect(listItems(followingList)).toEqual(['Thu, Dec 10 · 10:00', 'Mon, Dec 14 · 10:00', 'Thu, Dec 17 · 10:00']);
    expect(within(followingList).getByText('repeats without an end')).toBeTruthy();

    const allList = await scopeList(await screen.findByRole('button', { name: /All events/ }));
    expect(within(allList).getByText('repeats without an end')).toBeTruthy();
  });

  it('a refused rule change (2MO moved to Tuesday, interval changed) shows its message and turns Save off', async () => {
    // Both scopes refuse the shift, so the refusal stays in the form instead of the dialog;
    // untouched refusals under each scope stay covered in recurrence.dom.test.tsx.
    const MK = '2027-01-11T10:00:00.000Z';
    const monthlyMaster = () =>
      eventRow({
        rrule: 'FREQ=MONTHLY;BYDAY=2MO;COUNT=3',
        startAt: MK,
        endAt: '2027-01-11T11:00:00.000Z',
        startLocal: '2027-01-11T10:00:00',
      });
    act(() => useCalendarUiStore.setState({ selectedDate: '2027-01-11' }));
    const { calls } = await setupPreview({
      events: [{ ...monthlyMaster(), seriesId: MASTER, recurrenceInstanceStart: MK }],
      handlers: {
        [`GET /v1/calendar/events/${MASTER}`]: () => Response.json(monthlyMaster()),
        [`PATCH /v1/calendar/events/${MASTER}`]: () => Response.json(monthlyMaster()),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Platform standup'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByLabelText('Title');
    await user.click(screen.getByRole('button', { name: 'Event date' }));
    const days = await screen.findAllByRole('button', { name: /January 12th/ });
    await user.click(days[days.length - 1]);
    expect(await screen.findByText('Tue, Jan 12, 2027')).toBeTruthy();
    const every = screen.getByLabelText('Every') as HTMLInputElement;
    await user.tripleClick(every);
    await user.keyboard('2');
    expect(every.value).toBe('2');

    expect(await screen.findByText(/cannot move/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    expect(writes(calls, 'PATCH')).toEqual([]);
  });

  it('a master that fails to load shows no dates for "All events" or "following"', async () => {
    await setupPreview({
      events: [occurrence(K0), occurrence(K1)],
      handlers: { [`GET /v1/calendar/events/${MASTER}`]: () => envelope(404, 'not_found') },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(await screen.findByRole('button', { name: 'Save' }));

    const followingButton = await screen.findByRole('button', { name: /This and following events/ });
    expect(followingButton.getAttribute('aria-describedby')).toBeNull();
    expect((await screen.findByRole('button', { name: /All events/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(await screen.findByText('The series could not be loaded.')).toBeTruthy();
    expectAbsent(screen.queryByText(/Next occurrences/));
  });

  it('an exception row gets the same dialog lists', async () => {
    await setupPreview({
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
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText('Platform standup'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    expectAbsent(screen.queryByRole('combobox', { name: 'Repeat' }));
    const title = await screen.findByLabelText('Title');
    await user.clear(title);
    await user.type(title, 'Platform sync');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    const followingList = await scopeList(await screen.findByRole('button', { name: /This and following events/ }));
    expect(listItems(followingList)).toEqual(['Thu, Dec 10 · 10:00', 'Mon, Dec 14 · 10:00', 'Thu, Dec 17 · 10:00']);
    expect(within(followingList).getByText('5 in total')).toBeTruthy();

    const allList = await scopeList(await screen.findByRole('button', { name: /All events/ }));
    expect(listItems(allList)).toEqual(['Mon, Dec 7 · 10:00', 'Thu, Dec 10 · 10:00', 'Mon, Dec 14 · 10:00']);
    expect(within(allList).getByText('6 in total')).toBeTruthy();

    const thisList = await scopeList(await screen.findByRole('button', { name: /This event/ }));
    expect(listItems(thisList)).toEqual(['Wed, Dec 9 · 10:00']);
  });
});

describe('the form list caption', () => {
  it('an edited series carries the caption above its list', async () => {
    await setupPreview({ events: [occurrence(K0), occurrence(K1)] });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));

    expect(await screen.findByText('Dates if you save for all events')).toBeTruthy();
    expect(await screen.findByText('Next occurrences (6 in total)')).toBeTruthy();
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)[0]).toBe('Mon, Dec 7 · 10:00');
  });

  it('a new event lists its dates without the caption', async () => {
    await setupPreview({});
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /New Event/i }));
    await user.type(await screen.findByLabelText('Title'), 'Platform standup');
    await user.click(screen.getByRole('combobox', { name: 'Repeat' }));
    await user.click(await screen.findByRole('option', { name: 'Weekly' }));
    await user.click(screen.getByRole('button', { name: 'Thu' }));

    expect(await screen.findByText(/Next occurrences \(\d+ in total\)/)).toBeTruthy();
    expectAbsent(screen.queryByText('Dates if you save for all events'));
  });

  it('the form list is hidden while the series start has not loaded', async () => {
    await setupPreview({
      events: [occurrence(K0), occurrence(K1)],
      handlers: { [`GET /v1/calendar/events/${MASTER}`]: () => new Promise<Response>(() => {}) },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByText('Platform standup'))[1]);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByLabelText('Title');

    expectAbsent(screen.queryByText(/Next occurrences/));
    expectAbsent(screen.queryByText('Dates if you save for all events'));
  });
});
