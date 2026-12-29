import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen } from '@testing-library/react';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { tick } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
import { AT, eventRow, mountCalendar, ready, resetCalendarStore } from './calendarFocus.harness';

const ROOM = '0193b2c4-0000-7000-8000-0000000000d1';
const SERIES = '0193b2c4-0000-7000-8000-0000000000e3';

beforeEach(() => resetCalendarStore('2026-12-15'));

afterEach(async () => {
  cleanup();
  await tick(10);
});

// The DOM test has no layout, so these pin the classes the 390 px browser check relies on.
describe('month chips below 6rem', () => {
  it('give the space of the repeat mark and the holiday padding to the title', async () => {
    mountCalendar({
      events: [
        eventRow({
          id: SERIES,
          title: 'Supplier pricing review',
          roomId: ROOM,
          rrule: 'FREQ=WEEKLY;BYDAY=TU',
          seriesId: SERIES,
          recurrenceInstanceStart: '2026-12-15T10:00:00.000Z',
        }),
        eventRow({ id: '0193b2c4-0000-7000-8000-0000000000e4', title: 'Stock count', isAllDay: true, startOn: '2026-12-16', endOn: '2026-12-17' }),
      ],
      handlers: {
        'GET /v1/calendar/rooms': () =>
          Response.json({
            data: [
              {
                id: ROOM,
                name: 'Room A',
                floor: 'Floor 3',
                capacity: 8,
                equipment: [],
                color: 'blue',
                isApprovalRequired: false,
                notes: '',
                coverMediaId: null,
                mediaCount: 0,
                archivedAt: null,
                createdAt: AT,
                updatedAt: AT,
              },
            ],
            nextCursor: null,
          }),
        'GET /v1/calendar/holidays': () =>
          Response.json({
            data: [{ id: 'h-1', name: 'Founders Day', occursOn: '2026-12-18', kind: 'company', createdAt: AT, updatedAt: AT }],
            nextCursor: null,
          }),
      },
    });
    await ready();
    act(() => useCalendarUiStore.setState({ viewMode: 'month' }));

    const chip = await screen.findByRole('button', { name: '10:00 Repeats Supplier pricing review' });
    // Without `flex` the button sits on a text line and moves 3 px down at desktop width.
    expect(chip.classList.contains('flex')).toBe(true);
    expect(screen.getByLabelText('Repeats').parentElement?.className).toBe('@max-[6rem]:sr-only');
    // Month rows carry no room icon at any width; the room is in the event popover.
    expectAbsent(chip.querySelector('.lucide-building-2'));
    // The colour dot narrows to a bar instead of going away, so the row keeps its colour.
    const colour = chip.querySelector<HTMLElement>('[data-event-colour]');
    expect(colour?.className).toContain('@max-[6rem]:w-[3px]');
    expect(colour?.className).not.toContain('@max-[6rem]:hidden');

    // A two-day event has a chip on each day.
    expect(screen.getAllByRole('button', { name: 'All day Stock count' })).toHaveLength(2);

    const holiday = screen.getByTitle('Company Off: Founders Day');
    expect(holiday.classList.contains('@container')).toBe(true);
    const holidayName = holiday.firstElementChild;
    expect(holidayName?.textContent).toBe('Founders Day');
    expect(holidayName?.classList.contains('@max-[6rem]:[text-overflow:clip]')).toBe(true);
    expect(holidayName?.classList.contains('@max-[6rem]:px-0.5')).toBe(true);
  });
});
