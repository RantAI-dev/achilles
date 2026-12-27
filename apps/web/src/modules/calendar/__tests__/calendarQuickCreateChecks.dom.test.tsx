// Quick create keeps its promises: the working-hours notice, the hand-off to the full form, one
// request per draft, and nothing lost or closed by a late save, a press on the draft or Back.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { expectAbsent } from '../../../test/expectAbsent';
import { eventRow } from './calendarFocus.harness';
import { deferred, installLayoutStubs, mountView, restoreLayoutStubs, teamBusyHandlers } from './calendarFullDay.harness';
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

describe('quick create hand-off', () => {
  it('hands the team calendar and the focus to the full form', async () => {
    const { user, form } = await draftAt('11:00');
    await user.click(within(form).getByRole('button', { name: /Personal/ }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Core Platform' }));
    await user.click(within(form).getByRole('button', { name: 'More options' }));
    const full = await screen.findByRole('dialog', { name: /New Event/ });
    expect(within(full).getByRole('combobox', { name: 'Calendar layer' }).textContent).toContain('Team Sync');
    await waitFor(() => expect(full.contains(document.activeElement)).toBe(true));
  });
});

describe('quick create notices', () => {
  it('warns outside working hours and on a holiday, as the full form does', async () => {
    const late = await draftAt('20:00');
    expect(within(late.form).getByText('Outside your working hours')).toBeTruthy();
    cleanup();
    const holiday = {
      'GET /v1/calendar/holidays': () =>
        Response.json({ data: [{ id: 'h', name: 'Founders Day', occursOn: '2026-12-15', kind: 'public', createdAt: '', updatedAt: '' }], nextCursor: null }),
    };
    const { form } = await draftAt('11:00', holiday);
    expect(await within(form).findByText('Public holiday: Founders Day')).toBeTruthy();
  });
});

describe('quick create saving', () => {
  it('keeps one idempotency key for the draft when a retry moves the time', async () => {
    let tries = 0;
    const flaky = { 'POST /v1/calendar/events': (req: { body: unknown }) => (++tries === 1 ? new Response(null, { status: 503 }) : saved(req)) };
    const { user, form, calls } = await draftAt('11:00', flaky);
    await user.type(within(form).getByRole('textbox', { name: 'Title' }), 'Sync{Enter}');
    await waitFor(() => expect(tries).toBe(1));
    await pick(user, 'End time', '13:00');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(tries).toBe(2));
    const keys = calls.filter((c) => c.method === 'POST' && c.path === '/v1/calendar/events').map((c) => c.headers?.get('Idempotency-Key'));
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(await screen.findByText('Created “Sync”')).toBeTruthy();
  });

  it('a save that ends after its draft closed leaves the next draft open', async () => {
    const gate = deferred();
    const slow = { 'POST /v1/calendar/events': async (req: { body: unknown }) => (await gate.promise, saved(req)) };
    const { user, form } = await draftAt('11:00', slow);
    await user.type(within(form).getByRole('textbox', { name: 'Title' }), 'First{Enter}');
    await user.keyboard('{Escape}');
    await user.click(await screen.findByRole('button', { name: 'Schedule on Tue, Dec 15 at 15:00' }));
    await screen.findByRole('dialog', { name: 'New event' });
    await act(async () => gate.open());
    expect(await screen.findByText('Created “First”')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'New event' })).toBeTruthy();
  });

  it('a press on the draft block keeps the draft, and leaving the view drops it', async () => {
    const { user } = await draftAt('11:00');
    await user.click(document.querySelector<HTMLElement>('[data-quick-draft]')!);
    expect(screen.getByRole('dialog', { name: 'New event' })).toBeTruthy();
    act(() => useCalendarUiStore.setState({ viewMode: 'month' }));
    act(() => useCalendarUiStore.setState({ viewMode: 'day' }));
    await waitFor(() => expectAbsent(document.querySelector('[data-quick-draft]')));
  });
});
