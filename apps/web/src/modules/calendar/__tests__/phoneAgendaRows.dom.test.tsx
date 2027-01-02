// The rows and the sheet of the phone agenda: the sheet takes and returns the focus, Back closes only the
// sheet, a cancelled event keeps the Now line, and every row carries its marks and names itself.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../test/expectAbsent';
import { eventRow } from './calendarFocus.harness';
import { busyRow, installLayoutStubs, mountView, restoreLayoutStubs, teamBusyHandlers, timedEvent } from './calendarFullDay.harness';
import { endPhone, startPhone } from './phoneAgenda.harness';

const CANCELLED = { cancelledAt: '2026-12-14T09:00:00.000Z', cancelledById: 'u-x', cancelledByDisplayName: 'Chris Morgan' };

beforeEach(() => {
  installLayoutStubs();
  startPhone();
});
afterEach(() => {
  cleanup();
  restoreLayoutStubs();
  endPhone();
  setSystemTime();
});

const day = (name: string) => screen.getByRole('region', { name });

describe('phone agenda rows', () => {
  it('moves the focus into the sheet and back to its row, and Back closes only the sheet', async () => {
    await mountView('week', '2026-12-15', { events: [timedEvent('ev-plan', 'Sprint planning', '2026-12-15T10:00:00.000Z', '2026-12-15T11:00:00.000Z')] });
    const user = userEvent.setup();
    const row = await screen.findByRole('button', { name: /Sprint planning/ });
    row.focus();
    await user.keyboard('{Enter}');
    const sheet = await screen.findByRole('dialog', { name: 'Sprint planning' });
    await waitFor(() => expect(sheet.contains(document.activeElement)).toBe(true));
    await user.keyboard('{Escape}');
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'Sprint planning' })));
    await waitFor(() => expect(document.activeElement).toBe(row));

    await user.click(row);
    await screen.findByRole('dialog', { name: 'Sprint planning' });
    await act(async () => {
      window.history.replaceState(null, '');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'Sprint planning' })));
    expect(day('Tuesday 15 December')).toBeTruthy();
  });

  it('keeps the Now line beside a cancelled event, and offers Join on a running meeting', async () => {
    setSystemTime(new Date('2026-12-15T10:30:00.000Z'));
    await mountView('week', '2026-12-15', {
      capabilities: ['calendar', 'calendar.events', 'contacts', 'teams', 'chat', 'meetings'],
      events: [
        eventRow({ id: 'ev-off', title: 'Dropped sync', startAt: '2026-12-15T10:00:00.000Z', endAt: '2026-12-15T11:00:00.000Z', ...CANCELLED }),
        eventRow({
          id: 'ev-call',
          title: 'Design call',
          startAt: '2026-12-15T10:15:00.000Z',
          endAt: '2026-12-15T10:45:00.000Z',
          conference: { provider: 'achilles', meetingId: 'mtg-1' },
        }),
        timedEvent('ev-later', 'Later review', '2026-12-15T14:00:00.000Z', '2026-12-15T15:00:00.000Z'),
      ],
    });
    const today = await waitFor(() => day('Today'));
    expect(within(today).getByRole('button', { name: 'Join' })).toBeTruthy();
    expect(today.querySelector('[data-agenda-now]')).toBeNull();

    cleanup();
    await mountView('week', '2026-12-15', {
      events: [eventRow({ id: 'ev-off', title: 'Dropped sync', startAt: '2026-12-15T10:00:00.000Z', endAt: '2026-12-15T11:00:00.000Z', ...CANCELLED })],
    });
    await waitFor(() => expect(day('Today').querySelector('[data-agenda-now]')).toBeTruthy());
  });

  it('names a row by its visible text and keeps the cancelled and repeat marks on all-day chips', async () => {
    await mountView('week', '2026-12-15', {
      events: [
        eventRow({ id: 'ev-off', title: 'Dropped sync', startAt: '2026-12-15T10:00:00.000Z', endAt: '2026-12-15T11:00:00.000Z', ...CANCELLED }),
        eventRow({ id: 'ev-hol', title: 'Offsite', isAllDay: true, startOn: '2026-12-16', endOn: '2026-12-16', ...CANCELLED }),
        eventRow({ id: 'ev-rep', title: 'Stand-up day', isAllDay: true, startOn: '2026-12-16', endOn: '2026-12-16', rrule: 'FREQ=WEEKLY' }),
      ],
    });
    const row = await screen.findByRole('button', { name: /Dropped sync/ });
    expect(row.getAttribute('aria-label')).toBeNull();
    expect(row.textContent).toContain('Cancelled');
    const wednesday = day('Wednesday 16 December');
    const offsite = within(wednesday).getByRole('button', { name: /Offsite/ });
    expect(offsite.textContent).toContain('Cancelled');
    expect(offsite.querySelector('.line-through')).toBeTruthy();
    expect(within(within(wednesday).getByRole('button', { name: /Stand-up day/ })).getByLabelText('Repeats')).toBeTruthy();
  });

  it('shows a busy block of a teammate as a Busy row that opens its sheet', async () => {
    await mountView('week', '2026-12-15', { handlers: teamBusyHandlers([busyRow('2026-12-15T13:00:00.000Z', '2026-12-15T14:00:00.000Z')]) });
    const user = userEvent.setup();
    const busy = await screen.findByRole('button', { name: /^13:00 to 14:00 Busy Grace Hopper/ });
    await user.click(busy);
    expect(await screen.findByRole('dialog', { name: 'Busy' })).toBeTruthy();
  });
});
