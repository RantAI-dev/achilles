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
import { CalendarModule } from '../CalendarModule';

const AT = '2026-12-01T00:00:00.000Z';
const TEAM_ID = '0193b2c4-0000-7000-8000-000000000101';
const GRACE_ID = '0193b2c4-0000-7000-8000-0000000000a1';
const EVENT = '0193b2c4-0000-7000-8000-0000000000e1';
const MEETING = '0193b2c4-0000-7000-8000-0000000000f1';

type Handler = (req: { method: string; path: string; body: unknown }) => Response | Promise<Response>;
interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** One EventResponse row, cancelled by Grace on 6 Dec unless overridden. */
function eventRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: EVENT,
    title: 'Old Sync',
    description: '',
    location: '',
    layer: 'team',
    color: 'blue',
    isAllDay: false,
    startAt: '2026-12-08T10:00:00.000Z',
    endAt: '2026-12-08T11:00:00.000Z',
    startLocal: '2026-12-08T10:00:00',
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
      { userId: ME.user.id, displayName: ME.user.displayName, rsvp: 'needs_action' },
    ],
    kind: 'event',
    showAs: 'busy',
    visibility: 'default',
    conference: { provider: 'achilles', meetingId: MEETING, joinUrl: 'https://meet.test/old' },
    agendaDocId: null,
    rrule: null,
    seriesId: null,
    recurrenceInstanceStart: null,
    reminderMinutes: null,
    cancelledAt: '2026-12-06T12:00:00.000Z',
    cancelledById: GRACE_ID,
    cancelledByDisplayName: 'Grace Hopper',
    createdAt: AT,
    updatedAt: AT,
    ...over,
  };
}

async function setupCancelled(opts: { events: () => Record<string, unknown>[]; handlers?: Record<string, Handler> }) {
  const calls: Call[] = [];
  const me = {
    ...ME,
    organization: { ...ME.organization, role: 'owner' },
    capabilities: ['calendar', 'calendar.settings', 'calendar.events', 'calendar.recurrence', 'calendar.rsvp', 'meetings', 'contacts', 'teams', 'chat'],
  };
  const defaults: Record<string, Handler> = {
    'GET /v1/auth/me': () => Response.json(me),
    'GET /v1/calendar/settings': () =>
      Response.json({ defaultTimeZone: 'UTC', weekStartsOn: 'monday', workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' }, updatedAt: AT }),
    'GET /v1/calendar/holidays': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/calendar/rooms': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/teams': () =>
      Response.json({
        data: [{ id: TEAM_ID, handle: 'core', name: 'Core Platform', description: '', leadId: ME.user.id, autoSpace: false, defaultSpaceId: null, memberCount: 2, createdAt: AT, updatedAt: AT }],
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
    'GET /v1/calendar/events': () => Response.json({ data: opts.events(), nextCursor: null }),
    'POST /v1/calendar/free-busy': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/calendar/rooms/timeline': () => Response.json({ data: [], nextCursor: null }),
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
  const migrated = ['calendar', 'calendar.settings', 'calendar.events', 'calendar.recurrence', 'calendar.rsvp', 'meetings', 'contacts', 'teams', 'chat'];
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

describe('cancelled events in the calendar views', () => {
  it('strikes the title through with a Cancelled label in the week view and asks for cancelled events', async () => {
    const { calls } = await setupCancelled({ events: () => [eventRow()] });

    const title = await screen.findByText('Old Sync');
    expect(title.className).toContain('line-through');
    expect(screen.getByText('Cancelled')).toBeTruthy();
    expect(calls.some((c) => c.method === 'GET' && c.path.includes('/v1/calendar/events?') && c.path.includes('includeCancelled=true'))).toBe(true);
  });

  it('offers no Join, RSVP, Edit or Cancel in the popover, names who cancelled, and removes on click', async () => {
    let removed = false;
    const { calls } = await setupCancelled({
      events: () => (removed ? [] : [eventRow()]),
      handlers: {
        [`POST /v1/calendar/events/${EVENT}/remove-from-calendar`]: () => {
          removed = true;
          return new Response(null, { status: 204 });
        },
      },
    });

    const user = userEvent.setup();
    await user.click(await screen.findByText('Old Sync'));

    expect(await screen.findByText('Cancelled by Grace Hopper on Sun, Dec 6')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Join Meeting' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel Event' })).toBeNull();
    expect(screen.queryByText('Going?')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Remove from my calendar' }));
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'POST' && c.path === `/v1/calendar/events/${EVENT}/remove-from-calendar`)).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByText('Old Sync')).toBeNull();
    });
  });

  it('shows the cancelled-by line without a name and hides Edit and Cancel from the organizer', async () => {
    await setupCancelled({
      events: () => [
        eventRow({
          organizerId: ME.user.id,
          organizerDisplayName: ME.user.displayName,
          cancelledById: null,
          cancelledByDisplayName: null,
        }),
      ],
    });

    const user = userEvent.setup();
    await user.click(await screen.findByText('Old Sync'));

    expect(await screen.findByText('Cancelled on Sun, Dec 6')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Join Meeting' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel Event' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove from my calendar' })).toBeTruthy();
  });

  it('keeps the cancelled marker beside a truncated title in week-timed, week all-day, month and day all-day chips', async () => {
    const longTitle = 'Quarterly planning retrospective cancellation drill for the whole platform team';
    await setupCancelled({
      events: () => [
        eventRow({ title: longTitle }),
        eventRow({
          id: '0193b2c4-0000-7000-8000-0000000000e4',
          title: 'Sprint planning',
          startAt: '2026-12-09T10:00:00.000Z',
          endAt: '2026-12-09T11:00:00.000Z',
          startLocal: '2026-12-09T10:00:00',
          cancelledAt: null,
          cancelledById: null,
          cancelledByDisplayName: null,
        }),
        eventRow({
          id: '0193b2c4-0000-7000-8000-0000000000e3',
          title: 'All-day retrospective cancellation drill for the whole platform',
          isAllDay: true,
          startAt: '2026-12-07T00:00:00.000Z',
          endAt: '2026-12-08T00:00:00.000Z',
          startLocal: null,
          timeZone: null,
          durationMinutes: null,
          startOn: '2026-12-07',
          endOn: '2026-12-07',
        }),
      ],
    });

    // Week timed chip: the title truncates itself (min-w-0) and the marker is a
    // non-shrinking sibling, never part of the truncated text.
    const title = await screen.findByText(longTitle);
    expect(title.className).toContain('truncate');
    expect(title.className).toContain('min-w-0');
    const weekChip = title.closest('button');
    const badge = screen.getAllByText('Cancelled').find((b) => weekChip?.contains(b));
    expect(badge).toBeTruthy();
    expect(title.contains(badge!)).toBe(false);
    expect(badge!.closest('.truncate')).toBeNull();
    expect(badge!.parentElement?.className).toContain('shrink-0');
    // The word itself appears once the chip is wide enough to hold it.
    expect(badge!.className).toContain('@min-[9rem]:not-sr-only');

    // Week all-day chip: the same flex contract inside its column container.
    const weekAllDayTitle = screen.getByText('All-day retrospective cancellation drill for the whole platform');
    expect(weekAllDayTitle.className).toContain('truncate');
    expect(weekAllDayTitle.className).toContain('min-w-0');
    const weekAllDayChip = weekAllDayTitle.closest('button');
    expect(weekAllDayChip?.className).toContain('@container');
    const weekAllDayBadge = screen.getAllByText('Cancelled').find((b) => weekAllDayChip?.contains(b));
    expect(weekAllDayBadge).toBeTruthy();
    expect(weekAllDayTitle.contains(weekAllDayBadge!)).toBe(false);
    expect(weekAllDayBadge!.parentElement?.className).toContain('shrink-0');

    const user = userEvent.setup();

    // Month chip: below 6rem the cancelled chip's time goes screen-reader-only
    // so the title and marker keep the width while the time stays in the name;
    // from 6rem up the time is shrink-0 like a live chip.
    await user.click(screen.getByRole('button', { name: 'Month' }));
    const monthTitle = await screen.findByText(longTitle);
    const monthChip = monthTitle.closest('button');
    expect(monthChip?.className).toContain('@container');
    const monthTime = [...monthChip!.querySelectorAll('span')].find((s) => s.textContent === '10:00');
    expect(monthTime).toBeTruthy();
    expect(monthTime!.className).toContain('@max-[6rem]:sr-only');
    expect(monthTime!.className).not.toContain('@max-[6rem]:hidden');
    expect(monthTime!.className).toContain('shrink-0');
    // The cancelled time stays in the chip's accessible name below the threshold.
    expect(screen.getByRole('button', { name: /10:00 Quarterly planning/ })).toBeTruthy();
    const monthBadge = screen.getAllByText('Cancelled').find((b) => monthChip?.contains(b));
    expect(monthBadge).toBeTruthy();
    expect(monthTitle.contains(monthBadge!)).toBe(false);
    expect(monthBadge!.parentElement?.className).toContain('shrink-0');
    // At phone widths the marker sheds its border and padding for the title.
    expect(monthBadge!.parentElement?.className).toContain('@max-[5rem]:px-0');
    // No tooltip repeats the word on any chip.
    expect(monthBadge!.parentElement?.hasAttribute('title')).toBe(false);

    // Ordinary month chip: below the same 6rem threshold as a cancelled chip it
    // becomes a container and its time goes screen-reader-only (never display
    // none), so the title keeps the width while the time stays in the accessible
    // name; the title clips without an ellipsis eating its only letters.
    const sprintTitle = await screen.findByText('Sprint planning');
    const sprintChip = sprintTitle.closest('button');
    const sprintTime = [...sprintChip!.querySelectorAll('span')].find((s) => s.textContent === '10:00');
    expect(sprintTime).toBeTruthy();
    expect(sprintTime!.className).toContain('shrink-0');
    expect(sprintTime!.className).toContain('@max-[6rem]:sr-only');
    expect(sprintTime!.className).not.toContain('@max-[6rem]:hidden');
    expect(sprintTime!.className).not.toContain('truncate');
    expect(sprintChip!.className).toContain('@container');
    // The narrow padding/gap sit on the inner row: a container query cannot
    // style the container element (the chip button) itself.
    const sprintRow = [...sprintChip!.querySelectorAll('span')].find((s) => s.className.includes('@max-[6rem]:px-0.5'));
    expect(sprintRow).toBeTruthy();
    expect(sprintTitle.className).toContain('@max-[6rem]:[text-overflow:clip]');
    // The color dot gives its width to the title too; the chip keeps its color.
    expect(sprintRow!.firstElementChild?.className).toContain('@max-[6rem]:hidden');
    // The time stays in the chip's accessible name even when it is not shown.
    expect(screen.getByRole('button', { name: '10:00 Sprint planning' })).toBeTruthy();

    // Day all-day chip: bounded by the row width, title truncates, marker stays.
    await user.click(screen.getByRole('button', { name: 'Day' }));
    const allDayTitle = await screen.findByText('All-day retrospective cancellation drill for the whole platform');
    expect(allDayTitle.className).toContain('truncate');
    expect(allDayTitle.className).toContain('min-w-0');
    const allDayChip = allDayTitle.closest('button');
    expect(allDayChip?.className).toContain('max-w-full');
    expect(allDayChip?.className).toContain('min-w-0');
    const allDayBadge = screen.getByText('Cancelled');
    expect(allDayTitle.contains(allDayBadge)).toBe(false);
    expect(allDayBadge.parentElement?.className).toContain('shrink-0');
  });

  it('labels a cancelled event in the month view and a cancelled all-day chip in the day view', async () => {
    await setupCancelled({
      events: () => [
        eventRow({ title: 'Timed Old', startAt: '2026-12-09T10:00:00.000Z', endAt: '2026-12-09T11:00:00.000Z', startLocal: '2026-12-09T10:00:00' }),
        eventRow({
          id: '0193b2c4-0000-7000-8000-0000000000e2',
          title: 'All Day Old',
          isAllDay: true,
          startAt: '2026-12-07T00:00:00.000Z',
          endAt: '2026-12-08T00:00:00.000Z',
          startLocal: null,
          timeZone: null,
          durationMinutes: null,
          startOn: '2026-12-07',
          endOn: '2026-12-07',
        }),
      ],
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Month' }));
    const monthTitle = await screen.findByText('Timed Old');
    expect(monthTitle.className).toContain('line-through');
    expect(screen.getAllByText('Cancelled').length).toBeGreaterThan(0);

    await user.click(screen.getByRole('button', { name: 'Day' }));
    const allDayTitle = await screen.findByText('All Day Old');
    expect(allDayTitle.className).toContain('line-through');
    expect(screen.getAllByText('Cancelled').length).toBeGreaterThan(0);
  });
});
