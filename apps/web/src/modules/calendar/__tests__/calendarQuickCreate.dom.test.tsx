// Quick create: a click on an empty slot drafts the event in place, with a small form beside it.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../test/expectAbsent';
import { eventRow } from './calendarFocus.harness';
import { busyRow, installLayoutStubs, mountView, restoreLayoutStubs, teamBusyHandlers } from './calendarFullDay.harness';
import { openAllHours } from './openAllHours';

beforeEach(() => {
  installLayoutStubs();
  openAllHours();
});
afterEach(() => {
  cleanup();
  restoreLayoutStubs();
});

const saveHandler = {
  'POST /v1/calendar/events': (req: { body: unknown }) => Response.json(eventRow(req.body as Record<string, unknown>), { status: 201 }),
};

async function draftAt(hour: string, handlers = {}) {
  const mounted = await mountView('day', '2026-12-15', { handlers: { ...teamBusyHandlers([]), ...saveHandler, ...handlers } });
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: `Schedule on Tue, Dec 15 at ${hour}` }));
  const form = await screen.findByRole('dialog', { name: 'New event' });
  return { ...mounted, user, form };
}

describe('quick create', () => {
  it('drafts the slot, names the block as it is typed and saves on Enter', async () => {
    const { user, form, calls } = await draftAt('14:00');
    const title = within(form).getByRole('textbox', { name: 'Title' });
    await waitFor(() => expect(document.activeElement).toBe(title));
    expect((within(form).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    await user.keyboard('Design sync');
    expect(document.querySelector('[data-quick-draft]')?.textContent).toContain('Design sync14:00–15:00');
    await user.keyboard('{Enter}');
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'New event' })));
    const post = calls.find((c) => c.method === 'POST' && c.path === '/v1/calendar/events');
    expect(post?.body).toMatchObject({ title: 'Design sync', startLocal: '2026-12-15T14:00:00', durationMinutes: 60, layer: 'personal' });
  });

  it('flags a busy guest and moves the draft to the next free time', async () => {
    const busy = busyRow('2026-12-15T09:00:00.000Z', '2026-12-15T09:30:00.000Z');
    const { user, form } = await draftAt('09:00', teamBusyHandlers([busy]));
    await user.type(within(form).getByRole('combobox', { name: 'Add guests' }), 'gra{Enter}');
    const status = await within(form).findByText(/Grace is busy 09:00–09:30/);
    expect(status).toBeTruthy();
    await user.click(within(form).getByRole('button', { name: 'Move to 09:30' }));
    expect(within(form).getByRole('combobox', { name: 'Start time' }).textContent).toContain('09:30');
    expect(within(form).getByRole('combobox', { name: 'End time' }).textContent).toContain('10:30');
    expect(await within(form).findByText('Everyone is free')).toBeTruthy();
  });

  it('carries what was typed into the full form', async () => {
    const { user, form } = await draftAt('16:00');
    await user.type(within(form).getByRole('textbox', { name: 'Title' }), 'Retro');
    await user.type(within(form).getByRole('combobox', { name: 'Add guests' }), 'gra{Enter}');
    await user.click(within(form).getByRole('button', { name: 'More options' }));
    const full = await screen.findByRole('dialog', { name: /New Event/ });
    expect((within(full).getByLabelText(/^Title/) as HTMLInputElement).value).toBe('Retro');
    expect(within(full).getByRole('combobox', { name: 'Start time' }).textContent).toContain('16:00');
    expect(within(full).getByRole('button', { name: 'Remove Grace Hopper' })).toBeTruthy();
  });

  it('drops the draft on Escape', async () => {
    const { user } = await draftAt('11:00');
    await user.keyboard('{Escape}');
    await waitFor(() => expectAbsent(document.querySelector('[data-quick-draft]')));
  });
});
