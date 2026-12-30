// On a phone, Week and Day show the week as an agenda: a strip of days, one section per day, and
// a tap opens the event in a sheet from the bottom instead of a popover beside a grid.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PHONE_QUERY } from '../../../lib/phone';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { expectAbsent } from '../../../test/expectAbsent';
import { installLayoutStubs, mountView, restoreLayoutStubs, timedEvent } from './calendarFullDay.harness';

const originalMatchMedia = window.matchMedia;
// happy-dom never ends a CSS animation, and a closing sheet waits for its own before it goes.
const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

function setPhone(phone: boolean) {
  window.matchMedia = ((query: string) =>
    ({
      matches: query === PHONE_QUERY ? phone : false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList);
}

const EVENTS = [
  timedEvent('ev-plan', 'Sprint planning', '2026-12-15T10:00:00.000Z', '2026-12-15T11:00:00.000Z'),
  timedEvent('ev-late', 'Late review', '2026-12-15T20:00:00.000Z', '2026-12-15T21:00:00.000Z'),
];

beforeEach(() => {
  installLayoutStubs();
  setPhone(true);
  document.head.append(noMotion);
});
afterEach(() => {
  cleanup();
  restoreLayoutStubs();
  window.matchMedia = originalMatchMedia;
  noMotion.remove();
});

const section = (name: string) => screen.getByRole('region', { name });

describe('phone agenda', () => {
  it('lists the week by day instead of the hour grid, with an add link on an empty day', async () => {
    await mountView('week', '2026-12-15', { events: EVENTS });
    const tuesday = await waitFor(() => section('Tuesday 15 December'));
    expect(within(tuesday).getByRole('button', { name: '10:00–11:00, Sprint planning' })).toBeTruthy();
    expect(within(tuesday).getByRole('button', { name: '20:00–21:00, Late review' })).toBeTruthy();
    expectAbsent(document.querySelector('[data-calendar-scroll="week"]'));
    expect(within(section('Saturday 19 December')).getByRole('button', { name: /Nothing planned/ })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/ }).length).toBeGreaterThanOrEqual(7);
  });

  it('shows Day as the same agenda, and offers Agenda instead of Day and Week', async () => {
    await mountView('day', '2026-12-15', { events: EVENTS });
    await waitFor(() => section('Tuesday 15 December'));
    expectAbsent(document.querySelector('[data-calendar-scroll="day"]'));
    await userEvent.setup().click(screen.getByRole('button', { name: /Agenda/ }));
    expect(await screen.findByRole('menuitemradio', { name: 'Agenda' })).toBeTruthy();
    expectAbsent(screen.queryByRole('menuitemradio', { name: 'Day' }));
    expectAbsent(screen.queryByRole('menuitemradio', { name: 'Week' }));
  });

  it('opens a tapped event in a sheet and closes it again', async () => {
    await mountView('week', '2026-12-15', { events: EVENTS });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '10:00–11:00, Sprint planning' }));
    const sheet = await screen.findByRole('dialog', { name: 'Sprint planning' });
    expect(within(sheet).getByRole('heading', { name: 'Sprint planning', level: 3 })).toBeTruthy();
    // A click, not a pointer sequence: vaul reads a CSS transform on pointer up that happy-dom does not compute.
    fireEvent.click(within(sheet).getByRole('button', { name: 'Close event details' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'Sprint planning' })));
  });

  it('picks a day from the strip, and opens the month from the handle', async () => {
    await mountView('week', '2026-12-15', { events: EVENTS });
    const user = userEvent.setup();
    await waitFor(() => section('Tuesday 15 December'));
    await user.click(screen.getByRole('button', { name: /^Thu, Dec 17/ }));
    await waitFor(() => expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-17'));
    expect(screen.getByRole('button', { name: /^Thu, Dec 17/ }).getAttribute('aria-pressed')).toBe('true');

    await user.click(screen.getByRole('button', { name: 'Show the month' }));
    const month = screen.getByRole('group', { name: 'Month' });
    expect(within(month).getAllByRole('button').length).toBeGreaterThanOrEqual(28);
    await user.click(within(month).getByRole('button', { name: /^Tue, Dec 29/ }));
    await waitFor(() => expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-29'));
    expect(screen.getByRole('group', { name: 'Week' })).toBeTruthy();
  });
});
