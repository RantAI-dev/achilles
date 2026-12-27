import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { tick } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
import { eventRow, mountCalendar, ready, resetCalendarStore } from './calendarFocus.harness';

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
const OFFSITE = eventRow({ id: id(9), title: 'Planning offsite', isAllDay: true, startOn: '2026-12-09', endOn: '2026-12-11' });

async function openMonth(events: Record<string, unknown>[]) {
  mountCalendar({ events });
  await ready();
  act(() => useCalendarUiStore.setState({ viewMode: 'month' }));
}

beforeEach(() => resetCalendarStore('2026-12-15'));

afterEach(async () => {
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

  it('keeps a full day to three rows and lists the whole day from "+2 more"', async () => {
    await openMonth(BUSY_DAY);
    await screen.findByRole('button', { name: '09:00 Design crit' });
    expectAbsent(screen.queryByRole('button', { name: '14:00 Hiring sync' }));
    await userEvent.setup().click(screen.getByRole('button', { name: '+2 more' }));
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
  });
});
