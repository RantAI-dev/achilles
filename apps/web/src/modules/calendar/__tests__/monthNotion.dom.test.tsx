import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { tick } from '../../../auth/__tests__/fakeServer';
import { PHONE_QUERY } from '../../../lib/phone';
import { expectAbsent } from '../../../test/expectAbsent';
import { eventRow, mountCalendar, ready, resetCalendarStore } from './calendarFocus.harness';

const originalMatchMedia = window.matchMedia;

function phoneViewport(): void {
  window.matchMedia = ((query: string) =>
    ({
      matches: query === PHONE_QUERY,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList) as typeof window.matchMedia;
}

const id = (n: number) => `0193b2c4-0000-7000-8000-0000000001${String(n).padStart(2, '0')}`;
const timed = (n: number, title: string, hour: number) =>
  eventRow({
    id: id(n),
    title,
    startAt: `2026-12-16T${String(hour).padStart(2, '0')}:00:00.000Z`,
    endAt: `2026-12-16T${String(hour).padStart(2, '0')}:30:00.000Z`,
    startLocal: `2026-12-16T${String(hour).padStart(2, '0')}:00:00`,
    durationMinutes: 30,
  });
const BUSY_DAY = [
  timed(1, 'Design crit', 9),
  timed(2, '1:1 with Grace', 11),
  timed(3, 'Vendor call', 13),
  timed(4, 'Hiring sync', 14),
  timed(5, 'Release cutover', 16),
];
const allDay = (n: number, title: string, startOn: string, endOn: string) => eventRow({ id: id(n), title, isAllDay: true, startOn, endOn });
const OFFSITE = eventRow({ id: id(9), title: 'Planning offsite', isAllDay: true, startOn: '2026-12-09', endOn: '2026-12-11' });

async function openMonth(events: Record<string, unknown>[]) {
  mountCalendar({ events });
  await ready();
  act(() => useCalendarUiStore.setState({ viewMode: 'month' }));
}

beforeEach(() => resetCalendarStore('2026-12-15'));

afterEach(async () => {
  window.matchMedia = originalMatchMedia;
  cleanup();
  await tick(10);
});

describe('month view, desktop', () => {
  it('shows a timed event as a row with its time at the end, still first in the name', async () => {
    await openMonth([BUSY_DAY[0]]);
    const row = await screen.findByRole('button', { name: '09:00 Design crit' });
    const time = [...row.querySelectorAll('span')].find((s) => s.textContent === '09:00');
    expect(time?.className).toContain('order-last');
    // A plain row: no pastel block behind a timed event.
    expect(row.className).not.toContain('cal-tone-');
  });

  it('joins the bars of a multi-day event so it reads as one span', async () => {
    await openMonth([OFFSITE]);
    const bars = await screen.findAllByRole('button', { name: 'All day Planning offsite' });
    expect(bars).toHaveLength(3);
    const [first, middle, last] = bars;
    expect(first.className).toContain('rounded-r-none');
    expect(first.className).not.toContain('rounded-l-none');
    expect(middle.className).toContain('rounded-l-none');
    expect(middle.className).toContain('rounded-r-none');
    expect(last.className).toContain('rounded-l-none');
    expect(last.className).not.toContain('rounded-r-none');
    // Only the first day shows the title; the joined days keep it for screen readers.
    expect(first.firstElementChild?.className).not.toContain('text-transparent');
    expect(middle.firstElementChild?.className).toContain('text-transparent');
  });

  it('keeps a full day to three rows, lists the whole day from "+2 more" and opens an event there', async () => {
    await openMonth(BUSY_DAY);
    await screen.findByRole('button', { name: '09:00 Design crit' });
    expectAbsent(screen.queryByRole('button', { name: '14:00 Hiring sync' }));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '+2 more' }));
    const list = await screen.findByRole('dialog', { name: 'Events on Wed, Dec 16' });
    expect(within(list).getAllByRole('button', { name: /^\d\d:\d\d / }).map((b) => b.textContent)).toEqual([
      '09:00Design crit',
      '11:001:1 with Grace',
      '13:00Vendor call',
      '14:00Hiring sync',
      '16:00Release cutover',
    ]);
    // The month stays open: "+N more" no longer jumps to Day.
    expect(useCalendarUiStore.getState().viewMode).toBe('month');
    await user.click(within(list).getByRole('button', { name: '14:00 Hiring sync' }));
    expect((await screen.findByRole('button', { name: 'Close event details' })).closest('[role="dialog"]')?.textContent).toContain('Hiring sync');
  });

  it('keeps a bar on its line for the whole week when another bar ends', async () => {
    await openMonth([allDay(20, 'Audit', '2026-12-07', '2026-12-09'), allDay(21, 'Roadshow', '2026-12-08', '2026-12-11')]);
    const bars = await screen.findAllByRole('button', { name: 'All day Roadshow' });
    expect(bars).toHaveLength(4);
    // Dec 8 and 9 share the days with Audit above; on Dec 10 and 11 the line above stays empty.
    for (const bar of bars.slice(2)) expect(bar.previousElementSibling?.getAttribute('aria-hidden')).toBe('true');
    expect(bars[2].className).toContain('rounded-l-none');
  });

  it('starts a titled piece after a day where the bar hides behind "+N more"', async () => {
    const earlier = [allDay(22, 'Stocktake', '2026-12-14', '2026-12-16'), allDay(23, 'Board visit', '2026-12-14', '2026-12-16')];
    await openMonth([...earlier, allDay(24, 'Freeze', '2026-12-15', '2026-12-16'), allDay(25, 'Team trip', '2026-12-16', '2026-12-17'), BUSY_DAY[0]]);
    const trip = await screen.findAllByRole('button', { name: 'All day Team trip' });
    // Dec 16 has no room for it, so only Dec 17 shows the bar, with its title and a rounded start.
    expect(trip).toHaveLength(1);
    expect(trip[0].className).not.toContain('rounded-l-none');
    expect(trip[0].firstElementChild?.className).not.toContain('text-transparent');
  });
});

describe('month view, phone', () => {
  const OVERNIGHT = eventRow({
    id: id(30), title: 'Night deploy', startAt: '2026-12-17T22:30:00.000Z', endAt: '2026-12-18T01:30:00.000Z', startLocal: '2026-12-17T22:30:00', durationMinutes: 180,
  });

  it('marks days with dots and lists the picked day under the grid', async () => {
    phoneViewport();
    await openMonth([...BUSY_DAY, OFFSITE, OVERNIGHT]);
    const month = await screen.findByRole('group', { name: 'Month' });
    const busy = within(month).getByRole('button', { name: 'Wed, Dec 16, 5 events' });
    // Titles never squeeze into the grid on a phone; three marks at most.
    expectAbsent(within(month).queryByText('Design crit'));
    expect(busy.querySelectorAll('i')).toHaveLength(3);

    const user = userEvent.setup();
    await user.click(busy);
    expect(busy.getAttribute('aria-pressed')).toBe('true');
    expect(useCalendarUiStore.getState().viewMode).toBe('month');
    const day = screen.getByRole('region', { name: 'Events on Wed, Dec 16' });
    expect(within(day).getByText('5 events')).toBeTruthy();
    // Each row names its time first, then the title; the visible time line repeats it.
    expect(within(day).getAllByRole('button').map((b) => b.textContent)).toEqual([
      '09:00–09:30 Design crit09:00–09:30',
      '11:00–11:30 1:1 with Grace11:00–11:30',
      '13:00–13:30 Vendor call13:00–13:30',
      '14:00–14:30 Hiring sync14:00–14:30',
      '16:00–16:30 Release cutover16:00–16:30',
    ]);
    await user.click(within(day).getByRole('button', { name: '13:00–13:30 Vendor call' }));
    const close = await screen.findByRole('button', { name: 'Close event details' });
    expect(close.closest('[role="dialog"]')?.textContent).toContain('Vendor call');
    await user.click(close);

    // The end is the real end time, not the start plus the length.
    await user.click(within(month).getByRole('button', { name: 'Thu, Dec 17, 1 event' }));
    expect(within(screen.getByRole('region', { name: 'Events on Thu, Dec 17' })).getByRole('button', { name: '22:30–01:30 Night deploy' })).toBeTruthy();

    await user.click(within(month).getByRole('button', { name: 'Thu, Dec 10, 1 event' }));
    expect(within(screen.getByRole('region', { name: 'Events on Thu, Dec 10' })).getByRole('button', { name: 'All day Planning offsite' })).toBeTruthy();

    await user.click(within(month).getByRole('button', { name: 'Tue, Dec 22' }));
    await user.click(within(screen.getByRole('region', { name: 'Events on Tue, Dec 22' })).getByRole('button', { name: 'New event' }));
    expect(useCalendarUiStore.getState().createEventPrefill).toEqual({ date: '2026-12-22' });
  });

  it('opens an event a notification names', async () => {
    phoneViewport();
    mountCalendar({ events: BUSY_DAY, eventsById: { [id(3)]: BUSY_DAY[2] } });
    await ready();
    act(() => useCalendarUiStore.setState({ viewMode: 'month' }));
    await screen.findByRole('group', { name: 'Month' });
    act(() => useCalendarUiStore.getState().focusCalendarEvent(id(3), null));
    const close = await screen.findByRole('button', { name: 'Close event details' }, { timeout: 4000 });
    expect(close.closest('[role="dialog"]')?.textContent).toContain('Vendor call');
  });
});
