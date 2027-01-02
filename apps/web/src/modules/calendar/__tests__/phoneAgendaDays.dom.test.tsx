// The days of the phone agenda: what spans several days shows on each, the list opens and stays on the
// chosen day while the events arrive, Today moves it back, and the last day can reach the top.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { eventRow } from './calendarFocus.harness';
import { busyRow, installLayoutStubs, mountView, restoreLayoutStubs, teamBusyHandlers, timedEvent } from './calendarFullDay.harness';
import { endPhone, startPhone } from './phoneAgenda.harness';

const sectionTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop');
const scrollTo = HTMLElement.prototype.scrollTo;
let jumps: number[] = [];

beforeEach(() => {
  installLayoutStubs();
  startPhone();
  jumps = [];
  // happy-dom has no layout: a day starts below 40 px per row of the days before it, so events that arrive
  // late push the later days down, as they do on a phone.
  Object.defineProperty(HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.dataset.agendaDay) return 0;
      let top = 0;
      for (let prev = this.previousElementSibling; prev; prev = prev.previousElementSibling) top += 40 * prev.querySelectorAll('button').length;
      return top;
    },
  });
  HTMLElement.prototype.scrollTo = function (this: HTMLElement, opts?: ScrollToOptions | number) {
    if (this.hasAttribute('data-phone-agenda') && typeof opts === 'object') jumps.push(opts.top ?? 0);
  } as typeof HTMLElement.prototype.scrollTo;
});
afterEach(() => {
  cleanup();
  restoreLayoutStubs();
  endPhone();
  setSystemTime();
  if (sectionTop) Object.defineProperty(HTMLElement.prototype, 'offsetTop', sectionTop);
  HTMLElement.prototype.scrollTo = scrollTo;
});

const day = (name: string) => screen.getByRole('region', { name });
const topOf = (name: string) => day(name).offsetTop;

describe('phone agenda days', () => {
  it('lists an event and a busy block on every day they cover, with that day’s part of the time', async () => {
    await mountView('week', '2026-12-15', {
      events: [timedEvent('ev-night', 'Night release', '2026-12-15T23:00:00.000Z', '2026-12-16T01:00:00.000Z')],
      handlers: teamBusyHandlers([busyRow('2026-12-17T09:00:00.000Z', '2026-12-19T12:00:00.000Z')]),
    });
    await waitFor(() => within(day('Wednesday 16 December')).getByRole('button', { name: /^00:00 to 01:00 Night release/ }));
    expect(within(day('Tuesday 15 December')).getByRole('button', { name: /^23:00 to 24:00 Night release/ })).toBeTruthy();
    await waitFor(() => within(day('Friday 18 December')).getByRole('button', { name: /^00:00 to 24:00 Busy/ }));
    expect(within(day('Thursday 17 December')).getByRole('button', { name: /^09:00 to 24:00 Busy/ })).toBeTruthy();
    expect(within(day('Saturday 19 December')).getByRole('button', { name: /^00:00 to 12:00 Busy/ })).toBeTruthy();
    const strip = screen.getByRole('group', { name: 'Week' });
    expect(within(strip).getByRole('button', { name: /^Fri, Dec 18/ }).querySelector('.h-1.w-1')?.classList.contains('invisible')).toBe(false);
  });

  it('keeps the chosen day at the top while the events push it down', async () => {
    await mountView('week', '2026-12-17', {
      events: [
        timedEvent('ev-a', 'Early one', '2026-12-14T08:00:00.000Z', '2026-12-14T09:00:00.000Z'),
        timedEvent('ev-c', 'Early three', '2026-12-14T10:00:00.000Z', '2026-12-14T11:00:00.000Z'),
        timedEvent('ev-b', 'Early two', '2026-12-15T08:00:00.000Z', '2026-12-15T09:00:00.000Z'),
      ],
    });
    await screen.findByRole('button', { name: /Early two/ });
    await waitFor(() => expect(jumps.at(-1)).toBe(topOf('Thursday 17 December')));
    expect(topOf('Thursday 17 December')).toBeGreaterThan(120);
  });

  it('moves the list back to today on Today, also when today is already the chosen day', async () => {
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    await mountView('week', '2026-12-16', { events: [timedEvent('ev-a', 'Stand-up', '2026-12-14T08:00:00.000Z', '2026-12-14T09:00:00.000Z')] });
    await screen.findByRole('button', { name: /Stand-up/ });
    act(() => useCalendarUiStore.setState({ selectedDate: '' }));
    await new Promise((r) => setTimeout(r, 150));
    const list = document.querySelector<HTMLElement>('[data-phone-agenda]')!;
    fireEvent.scroll(list);
    const before = jumps.length;
    await userEvent.setup().click(screen.getByRole('button', { name: 'Today' }));
    await waitFor(() => expect(jumps.length).toBeGreaterThan(before));
    expect(jumps.at(-1)).toBe(topOf('Today'));
  });

  it('lets the last day fill the list, so it can scroll up to the top', async () => {
    await mountView('week', '2026-12-15');
    await waitFor(() => day('Sunday 20 December'));
    expect(day('Sunday 20 December').className).toContain('min-h-full');
    expect(day('Saturday 19 December').className).not.toContain('min-h-full');
  });

  it('shows a holiday, a repeating event and the viewer’s time zone, and Add an event passes its day', async () => {
    await mountView('week', '2026-12-15', {
      events: [
        eventRow({ id: 'ev-rep', title: 'Weekly sync', startAt: '2026-12-15T02:30:00.000Z', endAt: '2026-12-15T03:00:00.000Z', rrule: 'FREQ=WEEKLY' }),
      ],
      handlers: {
        'GET /v1/calendar/holidays': () =>
          Response.json({
            data: [{ id: 'hol-1', occursOn: '2026-12-16', name: 'Founders Day', kind: 'company', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
            nextCursor: null,
          }),
      },
    });
    act(() => useCalendarUiStore.setState({ primaryTimezone: 'WIB (GMT+7)' }));
    const row = await waitFor(() => within(day('Tuesday 15 December')).getByRole('button', { name: /^09:30 to 10:00 Repeats Weekly sync/ }));
    expect(within(row).getByLabelText('Repeats')).toBeTruthy();
    expect(within(day('Wednesday 16 December')).getByText('Founders Day')).toBeTruthy();

    await userEvent.setup().click(within(day('Thursday 17 December')).getByRole('button', { name: /Nothing planned/ }));
    await waitFor(() => expect(useCalendarUiStore.getState().createEventPrefill?.date).toBe('2026-12-17'));
  });
});
