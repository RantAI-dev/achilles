// Typing into the event form must survive the data around it changing while the dialog is open:
// the day rolling over at midnight, and a rooms or teams refetch that lands changed data. The form
// fills once per opening (and again only for another event or prefill), so later changes of the
// same data never wipe what the user typed. Reopening fills fresh again.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { QueryClient } from '@tanstack/react-query';
import { ME, tick } from '../../../auth/__tests__/fakeServer';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { expectAbsent } from '../../../test/expectAbsent';
import { mountCalendar, resetCalendarStore } from './calendarFocus.harness';

const TITLE = 'Typed title';

function roomRow(name: string): Record<string, unknown> {
  return {
    id: '0193b2c4-0000-7000-8000-000000000201',
    name,
    capacity: 8,
    floor: '3F',
    equipment: [],
    color: 'amber',
    isApprovalRequired: false,
    notes: '',
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

function teamRow(name: string): Record<string, unknown> {
  return {
    id: '0193b2c4-0000-7000-8000-000000000101',
    handle: 'core',
    name,
    description: '',
    leadId: ME.user.id,
    autoSpace: false,
    defaultSpaceId: null,
    memberCount: 3,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

function mutableList<T>(first: T) {
  let current: T = first;
  const calls = { count: 0 };
  return {
    calls,
    change(next: T) {
      current = next;
    },
    handler: () => {
      calls.count += 1;
      return Response.json({ data: [current], nextCursor: null });
    },
  };
}

/** Clamps the minute interval to 20 ms so a mocked clock jump reaches the render. */
function clampMinuteInterval() {
  const realSetInterval = window.setInterval.bind(window);
  window.setInterval = ((fn: () => void, ms: number) =>
    realSetInterval(fn, ms === 60_000 ? 20 : ms)) as typeof window.setInterval;
  return () => {
    window.setInterval = realSetInterval;
  };
}

/** The provider pins its persisted zone while mounting, so the zone is set after it settles. */
function pinUtc() {
  useCalendarUiStore.setState({ primaryTimezone: 'UTC (GMT+0)' });
}

async function openAndType(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(await screen.findByRole('button', { name: /New Event/i }));
  const title = await screen.findByLabelText('Title');
  await user.type(title, TITLE);
}

async function mountAndType(
  opts: Parameters<typeof mountCalendar>[0]
): Promise<{ calls: ReturnType<typeof mountCalendar>['calls']; queryClient: QueryClient }> {
  const { calls, queryClient } = mountCalendar(opts);
  const user = userEvent.setup();
  await screen.findByRole('button', { name: /New Event/i });
  act(() => pinUtc());
  await openAndType(user);
  return { calls, queryClient };
}

function titleValue(): string {
  return (screen.getByLabelText('Title') as HTMLInputElement).value;
}

beforeEach(() => resetCalendarStore('2026-12-15'));

afterEach(async () => {
  cleanup();
  setSystemTime();
  await tick(10);
});

describe('the event form keeps typed input while open', () => {
  it('keeps the title when the day rolls over at midnight', async () => {
    const restore = clampMinuteInterval();
    setSystemTime(new Date('2026-12-11T23:59:30.000Z'));
    try {
      mountCalendar({});
      const user = userEvent.setup();
      await screen.findByRole('button', { name: /New Event/i });
      act(() => pinUtc());
      await openAndType(user);

      // Midnight passes: the minute tick re-renders the module, and the form's today rolls over.
      setSystemTime(new Date('2026-12-12T00:00:30.000Z'));
      await tick(150);
      expect(titleValue()).toBe(TITLE);
    } finally {
      restore();
    }
  });

  it('keeps the title when a rooms refetch lands changed data', async () => {
    const rooms = mutableList(roomRow('Boardroom'));
    const { queryClient } = await mountAndType({ handlers: { 'GET /v1/calendar/rooms': () => rooms.handler() } });

    rooms.change(roomRow('Boardroom West'));
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['cal'] });
    });
    await waitFor(() => expect(rooms.calls.count).toBeGreaterThan(1));
    // Let the refetch's render and its effects settle before reading the field.
    await act(async () => {
      await tick(50);
    });
    expect(titleValue()).toBe(TITLE);
  });

  it('keeps the title when a teams refetch lands changed data', async () => {
    const teams = mutableList(teamRow('Core Platform'));
    const { queryClient } = await mountAndType({ handlers: { 'GET /v1/teams': () => teams.handler() } });

    teams.change(teamRow('Core Platform Renamed'));
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['dir'] });
    });
    await waitFor(() => expect(teams.calls.count).toBeGreaterThan(1));
    await act(async () => {
      await tick(50);
    });

    expect(titleValue()).toBe(TITLE);
  });

  it('saves what the user sees after a rooms refetch lands changed data', async () => {
    const rooms = mutableList(roomRow('Boardroom'));
    const { calls, queryClient } = await mountAndType({
      handlers: {
        'GET /v1/calendar/rooms': () => rooms.handler(),
        'POST /v1/calendar/events': (req) => Response.json(eventRow(req.body as Record<string, unknown>), { status: 201 }),
      },
    });

    rooms.change(roomRow('Boardroom West'));
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['cal'] });
    });
    await waitFor(() => expect(rooms.calls.count).toBeGreaterThan(1));
    await act(async () => {
      await tick(50);
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.path === '/v1/calendar/events');
      expect((post?.body as { title?: string }).title).toBe(TITLE);
    });
  });

  it('fills fresh again when the dialog is reopened', async () => {
    await mountAndType({});
    const user = userEvent.setup();

    const close = screen.getByRole('button', { name: 'Close dialog' });
    // Close sits outside the scrolling fields, so a long form never scrolls it away.
    expect(screen.getByLabelText('Title').closest('[data-form-fields]')).toBeTruthy();
    expectAbsent(close.closest('[data-form-fields]'));
    await user.click(close);
    await waitFor(() => expectAbsent(screen.queryByLabelText('Title')));
    await user.click(await screen.findByRole('button', { name: /New Event/i }));

    expect(titleValue()).toBe('');
  });
});
