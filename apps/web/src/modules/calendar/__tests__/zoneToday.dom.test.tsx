// The Calendar opens on the calendar zone's day, not the computer's: the store seeds no day, an
// unpicked selection follows the zone's today, and the day view draws its now line only on that
// day. Fixed at 2026-12-12T01:30Z — Saturday in UTC and Jakarta, still Friday 17:30 in Los
// Angeles — the header, the today badge and the now line at half past all say 11 December.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, cleanup, render, screen } from '@testing-library/react';
import { mountCalendar, resetCalendarStore } from './calendarFocus.harness';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { openAllHours } from './openAllHours';

// These tests read the full 24-hour grid.
beforeEach(openAllHours);

afterEach(() => {
  cleanup();
  setSystemTime();
});

describe('Calendar today in the calendar zone', () => {
  it('opens the day view on the zone day, with the now line on it', async () => {
    setSystemTime(new Date('2026-12-12T01:30:00.000Z'));
    resetCalendarStore('');
    mountCalendar({});
    await screen.findByRole('button', { name: /New Event/i });
    // The provider pins its persisted zone while mounting, so the zone is set after it settles.
    act(() => useCalendarUiStore.setState({ primaryTimezone: 'PST (GMT-8)', viewMode: 'day' }));

    expect(screen.getByRole('heading', { level: 1, name: 'Fri, Dec 11' })).toBeTruthy();
    const badge = [...document.querySelectorAll('span')].find((el) =>
      el.className.includes('bg-[var(--cal-today)]')
    );
    expect(badge?.textContent).toBe('11');
    // 17.5h at 72px per hour from midnight: half past five, not the computer's hour.
    const nowLine = [...document.querySelectorAll('div')].find(
      (el) => (el as HTMLElement).style.top === '1260px'
    );
    expect(nowLine).toBeTruthy();
  });

  it('keeps the day the user picked while the zone day moves on', async () => {
    setSystemTime(new Date('2026-12-12T01:30:00.000Z'));
    resetCalendarStore('2026-12-15');
    mountCalendar({});
    await screen.findByRole('button', { name: /New Event/i });
    act(() => useCalendarUiStore.setState({ primaryTimezone: 'PST (GMT-8)', viewMode: 'day' }));

    expect(screen.getByRole('heading', { level: 1, name: 'Tue, Dec 15' })).toBeTruthy();
    const badge = [...document.querySelectorAll('span')].find((el) =>
      el.className.includes('bg-[var(--cal-today)]')
    );
    expect(badge).toBeUndefined();
  });
});
