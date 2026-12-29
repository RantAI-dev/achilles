// Guests and rooms in quick create: free rooms only, a booked room holds Save, true free/busy lines,
// and the guest field's keys.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
import { ME } from '../../../auth/__tests__/fakeServer';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { expectAbsent } from '../../../test/expectAbsent';
import { eventRow } from './calendarFocus.harness';
import {
  GRACE_ID, ROOM_ID, ROOM_TWO_ID, TEAM_ID, bookingEntry, busyRow, deferred, installLayoutStubs, mountView, restoreLayoutStubs,
  roomRow, roomsHandlers, teamBusyHandlers,
} from './calendarFullDay.harness';
import { openAllHours } from './openAllHours';

beforeEach(() => {
  installLayoutStubs();
  openAllHours();
});
afterEach(() => {
  cleanup();
  restoreLayoutStubs();
});

const saved = (req: { body: unknown }) => Response.json(eventRow(req.body as Record<string, unknown>), { status: 201 });
const rooms = [roomRow(), roomRow({ id: ROOM_TWO_ID, name: 'Focus Pod', floor: '2F', capacity: 4 })];
// Boardroom is booked 13:00–14:00.
const booked = roomsHandlers([bookingEntry({ startAt: '2026-12-15T13:00:00.000Z', endAt: '2026-12-15T14:00:00.000Z' })], rooms);

async function draftAt(hour: string, handlers: Record<string, unknown> = {}) {
  const all = { ...teamBusyHandlers([]), 'POST /v1/calendar/events': saved, ...handlers };
  const mounted = await mountView('day', '2026-12-15', { handlers: all as never, aside: <Toaster /> });
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: `Schedule on Tue, Dec 15 at ${hour}` }));
  return { ...mounted, user, form: await screen.findByRole('dialog', { name: 'New event' }) };
}
const pick = async (user: ReturnType<typeof userEvent.setup>, name: string, option: string) => {
  await user.click(screen.getByRole('combobox', { name }));
  await user.click(await screen.findByRole('option', { name: option }));
};

describe('quick create rooms', () => {
  it('lists only free rooms, holds Save on a booked one and saves the room chosen', async () => {
    const { user, form, calls } = await draftAt('13:00', booked);
    await user.click(within(form).getByRole('button', { name: 'Add room' }));
    const list = await within(form).findByRole('group', { name: 'Free rooms' });
    await waitFor(() => expect(list.textContent).toContain('Focus Pod'));
    expect(list.textContent).not.toContain('Boardroom');

    await pick(user, 'Start time', '11:00');
    await user.click(await within(form).findByRole('button', { name: /Boardroom/ }));
    await user.type(within(form).getByRole('textbox', { name: 'Title' }), 'Planning');
    await pick(user, 'Start time', '13:00');
    expect(within(form).getByRole('alert').textContent).toBe('Booked at this time');
    expect((within(form).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    await user.type(within(form).getByRole('textbox', { name: 'Title' }), '{Enter}');
    expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/calendar/events')).toBe(false);

    await pick(user, 'Start time', '11:00');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.find((c) => c.method === 'POST' && c.path === '/v1/calendar/events')?.body).toMatchObject({ roomId: ROOM_ID }));
    expect(await screen.findByText('Created “Planning”')).toBeTruthy();
  }, 15_000);

  it('calls no room free while the bookings are still loading', async () => {
    const gate = deferred();
    const slow = { ...booked, 'GET /v1/calendar/rooms/timeline': async () => (await gate.promise, Response.json({ data: [], nextCursor: null })) };
    const { user, form } = await draftAt('13:00', slow);
    await user.click(within(form).getByRole('button', { name: 'Add room' }));
    expect(await within(form).findByText('Checking which rooms are free…')).toBeTruthy();
    expectAbsent(within(form).queryByRole('button', { name: /Focus Pod/ }));
  });

  it('hands the chosen room to the full form', async () => {
    const { user, form } = await draftAt('11:00', booked);
    await user.click(within(form).getByRole('button', { name: 'Add room' }));
    await user.click(await within(form).findByRole('button', { name: /Focus Pod/ }));
    await user.click(within(form).getByRole('button', { name: 'More options' }));
    await screen.findByRole('dialog', { name: /New Event/ });
    // The full form lists every room by name, so only the prefill shows which one was chosen.
    expect(useCalendarUiStore.getState().createEventPrefill?.roomId).toBe(ROOM_TWO_ID);
  });

  const unclearFailures: [string, () => Response][] = [
    ['a 503', () => new Response(null, { status: 503 })],
    ['a dropped connection', () => {
      throw new TypeError('Failed to fetch');
    }],
  ];
  it.each(unclearFailures)('keeps the retry open when its own booking shows the room as taken after %s', async (_name, fail) => {
    let tries = 0;
    const own = bookingEntry({ roomId: ROOM_TWO_ID, startAt: '2026-12-15T11:00:00.000Z', endAt: '2026-12-15T12:00:00.000Z', bookedById: ME.user.id });
    const flaky = {
      ...booked,
      'GET /v1/calendar/rooms/timeline': () => Response.json({ data: tries > 0 ? [own] : [], nextCursor: null }),
      'POST /v1/calendar/events': (req: { body: unknown }) => (++tries === 1 ? fail() : saved(req)),
    };
    const { user, form, calls, queryClient } = await draftAt('11:00', flaky);
    await user.click(within(form).getByRole('button', { name: 'Add room' }));
    await user.click(await within(form).findByRole('button', { name: /Focus Pod/ }));
    await user.type(within(form).getByRole('textbox', { name: 'Title' }), 'Retro{Enter}');
    await waitFor(() => expect(tries).toBe(1));
    const timelineReads = () => calls.filter((c) => c.path.startsWith('/v1/calendar/rooms/timeline')).length;
    const before = timelineReads();
    await act(() => queryClient.invalidateQueries({ queryKey: ['cal'] }));
    await waitFor(() => expect(timelineReads()).toBeGreaterThan(before));
    expectAbsent(within(form).queryByText('Booked at this time'));

    await user.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(tries).toBe(2));
    const keys = calls.filter((c) => c.method === 'POST' && c.path === '/v1/calendar/events').map((c) => c.headers?.get('Idempotency-Key'));
    expect(keys[1]).toBe(keys[0]);
    expect(await screen.findByText('Created “Retro”')).toBeTruthy();
  }, 15_000);

  it('drops a chosen room that is archived while the draft is open', async () => {
    let list = rooms;
    const changing = { ...booked, 'GET /v1/calendar/rooms': () => Response.json({ data: list, nextCursor: null }) };
    const { user, form, calls, queryClient } = await draftAt('11:00', changing);
    await user.click(within(form).getByRole('button', { name: 'Add room' }));
    await user.click(await within(form).findByRole('button', { name: /Focus Pod/ }));
    await user.type(within(form).getByRole('textbox', { name: 'Title' }), 'Retro');
    list = [rooms[0]];
    await act(() => queryClient.invalidateQueries({ queryKey: ['cal'] }));
    await waitFor(() => expectAbsent(within(form).queryByRole('button', { name: /Remove room/ })));
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.find((c) => c.method === 'POST' && c.path === '/v1/calendar/events')?.body).toMatchObject({ roomId: null }));
  }, 15_000);
});

describe('quick create guests', () => {
  const three = {
    'GET /v1/contacts/directory': () =>
      Response.json({
        data: [
          { id: ME.user.id, displayName: ME.user.displayName, email: ME.user.email, role: 'owner', managerId: null, teamIds: [TEAM_ID] },
          { id: GRACE_ID, displayName: 'Grace Hopper', email: 'grace@test', role: 'member', managerId: null, teamIds: [TEAM_ID] },
          { id: 'u-grant', displayName: 'Grant Lee', email: 'grant@test', role: 'member', managerId: null, teamIds: [] },
        ],
        nextCursor: null,
      }),
  };

  it('moves through suggestions with the arrows, Backspace removes the last guest and Escape closes only the list', async () => {
    const { user, form } = await draftAt('11:00', three);
    const field = within(form).getByRole('combobox', { name: 'Add guests' });
    await user.type(field, 'gra');
    await user.keyboard('{ArrowDown}{Enter}');
    expect(within(form).getByRole('button', { name: 'Remove Grant Lee' })).toBeTruthy();
    await user.keyboard('{Backspace}');
    expectAbsent(within(form).queryByRole('button', { name: 'Remove Grant Lee' }));
    await user.type(field, 'gra');
    await user.keyboard('{Escape}');
    expectAbsent(within(form).queryByRole('listbox', { name: 'People' }));
    expect(screen.getByRole('dialog', { name: 'New event' })).toBeTruthy();
  });

  it('says a hidden calendar is hidden, not free, and dates a long busy block from the day it began', async () => {
    const hidden = { 'POST /v1/calendar/free-busy': () => Response.json({ data: [{ userId: GRACE_ID, visibility: 'hidden', busy: [] }], nextCursor: null }) };
    const { user, form } = await draftAt('09:00', hidden);
    await user.type(within(form).getByRole('combobox', { name: 'Add guests' }), 'gra{Enter}');
    expect(await within(form).findByText("Grace's availability is hidden")).toBeTruthy();
    expectAbsent(within(form).queryByText('Everyone is free'));
    cleanup();

    const long = teamBusyHandlers([busyRow('2026-12-14T23:00:00.000Z', '2026-12-15T23:00:00.000Z')]);
    const again = await draftAt('09:00', long);
    await again.user.type(within(again.form).getByRole('combobox', { name: 'Add guests' }), 'gra{Enter}');
    expect(await within(again.form).findByText(/Grace is busy Mon, Dec 14 23:00 – Tue 23:00/)).toBeTruthy();
  });
});
