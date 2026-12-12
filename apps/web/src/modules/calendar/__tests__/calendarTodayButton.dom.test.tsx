// The Today button clears the picked day ('' = follow the zone's today) instead of writing one, so
// the Calendar keeps following midnight after it. Pressing Today while already on today changes
// nothing: the store stays '' and the shown day is the same.
import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { tick } from '../../../auth/__tests__/fakeServer';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { mountCalendar, resetCalendarStore } from './calendarFocus.harness';

const FROM = '2026-12-12T01:30:00.000Z'; // Saturday in UTC, still Friday 17:30 in Los Angeles
const MIDNIGHT = '2026-12-12T08:05:00.000Z'; // the Los Angeles day turns at 08:00Z

afterEach(async () => {
  cleanup();
  setSystemTime();
  await tick(10);
});

/** Clamps the minute interval to 20 ms so a mocked clock jump reaches the render. */
function clampMinuteInterval() {
  const realSetInterval = window.setInterval.bind(window);
  window.setInterval = ((fn: () => void, ms: number) =>
    realSetInterval(fn, ms === 60_000 ? 20 : ms)) as typeof window.setInterval;
  return () => {
    window.setInterval = realSetInterval;
  };
}

describe('the Calendar Today button', () => {
  it('clears the pick, and the day follows midnight again', async () => {
    // The shim wraps the interval's creation, so the mounted tick runs at 20 ms in the test.
    const restore = clampMinuteInterval();
    setSystemTime(new Date(FROM));
    try {
      resetCalendarStore('2026-12-15');
      mountCalendar({});
      await screen.findByRole('button', { name: /New Event/i });
      act(() => useCalendarUiStore.setState({ primaryTimezone: 'PST (GMT-8)', viewMode: 'day' }));
      const user = userEvent.setup();

      expect(screen.getByRole('heading', { level: 1, name: 'Tue, Dec 15' })).toBeTruthy();
      await user.click(screen.getByRole('button', { name: 'Today' }));
      expect(screen.getByRole('heading', { level: 1, name: 'Fri, Dec 11' })).toBeTruthy();
      expect(useCalendarUiStore.getState().selectedDate).toBe('');

      // The shown day is not pinned: midnight rolls it without user action.
      setSystemTime(new Date(MIDNIGHT));
      await waitFor(
        () => expect(screen.getByRole('heading', { level: 1, name: 'Sat, Dec 12' })).toBeTruthy(),
        { timeout: 4000 }
      );
    } finally {
      restore();
    }
  });

  it('changes nothing when today is already showing', async () => {
    setSystemTime(new Date(FROM));
    resetCalendarStore('');
    mountCalendar({});
    await screen.findByRole('button', { name: /New Event/i });
    act(() => useCalendarUiStore.setState({ primaryTimezone: 'PST (GMT-8)', viewMode: 'day' }));
    const user = userEvent.setup();

    expect(screen.getByRole('heading', { level: 1, name: 'Fri, Dec 11' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Today' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Fri, Dec 11' })).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('');
  });
});
