// The busy popover: only that a teammate is busy, when and whose, then a meeting right after it or
// a message to them.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ME } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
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

const caps = (list: string[]) => ({
  'GET /v1/auth/me': () =>
    Response.json({ ...ME, organization: { ...ME.organization, role: 'owner' }, capabilities: list }),
});
const ALL = ['calendar', 'calendar.settings', 'calendar.events', 'contacts', 'teams', 'chat'];

async function open(capabilities = ALL) {
  const row = busyRow('2026-12-15T09:00:00.000Z', '2026-12-15T09:30:00.000Z');
  await mountView('day', '2026-12-15', { handlers: { ...teamBusyHandlers([row]), ...caps(capabilities) } });
  const user = userEvent.setup();
  await user.click(await screen.findByText('Busy · Grace Hopper'));
  await screen.findByRole('button', { name: 'Close availability details' });
  return { user, pop: screen.getByRole('dialog') };
}

describe('busy popover', () => {
  it('says busy, when and whose, without the event', async () => {
    const { pop } = await open();
    expect(within(pop).getByRole('heading').textContent).toBe('Busy');
    expect(within(pop).getByText('Tue, Dec 15 · 09:00–09:30')).toBeTruthy();
    expect(within(pop).getByText('Grace Hopper')).toBeTruthy();
    expect(within(pop).getByText('Only free and busy times are shared')).toBeTruthy();
    expect(pop.textContent).not.toContain('(0.5h)');
  });

  it('opens a new event right after the block with the teammate added', async () => {
    const { user, pop } = await open();
    await user.click(within(pop).getByRole('button', { name: /Meet after this/ }));
    const form = await screen.findByRole('dialog', { name: /New event/i });
    expect(form.textContent).toContain('Attendees (2)');
    expect(within(form).getByLabelText('Start time').textContent).toContain('09:30');
  });

  it('offers no Message without chat', async () => {
    const { pop } = await open(ALL.filter((c) => c !== 'chat'));
    expect(within(pop).getByRole('button', { name: /Meet after this/ })).toBeTruthy();
    expectAbsent(within(pop).queryByRole('button', { name: 'Message' }));
  });
});
