import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { getTodayIso } from '../../../lib/schedule';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { eventRow, mountCalendar, ready, resetCalendarStore } from './calendarFocus.harness';
import { tick } from '../../../auth/__tests__/fakeServer';

const SYNC = '0193b2c4-0000-7000-8000-0000000000e1';
const STANDUP = '0193b2c4-0000-7000-8000-0000000000d1';
const MISSING = '0193b2c4-0000-7000-8000-0000000000ff';
const UNAVAILABLE = 'This event is no longer available';

beforeEach(() => resetCalendarStore('2026-12-21'));

afterEach(async () => {
  cleanup();
  await tick(10);
});

/** The popover of an event the caller organizes shows an Edit button; no other view does. */
function popoverOpen() {
  return screen.findByRole('button', { name: 'Edit' }, { timeout: 4000 });
}

describe('calendar focus from a notification', () => {
  it('moves to the event date and opens its popover', async () => {
    const sync = eventRow({ id: SYNC, title: 'Weekly product sync' });
    mountCalendar({ events: [sync], eventsById: { [SYNC]: sync } });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(SYNC, null));

    await waitFor(() => expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-15'));
    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().focusEvent).toBeNull();
  });

  it('opens a series master on today, on its occurrence in the loaded window', async () => {
    const today = getTodayIso();
    const master = eventRow({
      id: STANDUP,
      title: 'Platform standup',
      rrule: 'FREQ=DAILY;COUNT=10',
      startAt: `${today}T10:00:00.000Z`,
      endAt: `${today}T11:00:00.000Z`,
      startLocal: `${today}T10:00:00`,
      recurrenceInstanceStart: `${today}T10:00:00.000Z`,
    });
    mountCalendar({ events: [master], eventsById: { [STANDUP]: master } });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));

    await waitFor(() => expect(useCalendarUiStore.getState().selectedDate).toBe(today));
    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().focusEvent).toBeNull();
  });

  it('shows the unavailable message and clears the focus for a missing event', async () => {
    mountCalendar({ events: [], eventsById: { [MISSING]: null } });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(MISSING, null));

    expect(await screen.findByText(UNAVAILABLE, {}, { timeout: 4000 })).toBeTruthy();
    expect(useCalendarUiStore.getState().focusEvent).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  });

  it('dismisses the unavailable message', async () => {
    const user = userEvent.setup();
    mountCalendar({ events: [], eventsById: { [MISSING]: null } });
    await ready();
    act(() => useCalendarUiStore.getState().focusCalendarEvent(MISSING, null));
    await screen.findByText(UNAVAILABLE, {}, { timeout: 4000 });

    await user.click(screen.getByRole('button', { name: 'Dismiss' }));

    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
  });
});
