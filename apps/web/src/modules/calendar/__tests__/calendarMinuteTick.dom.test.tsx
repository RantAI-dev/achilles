// The minute tick re-renders clock-driven values without user action. The tick value itself must
// move when the clock crosses a minute — a rollover test of the day view alone cannot pin this,
// because a mocked clock jump expires other timers and re-renders the tree anyway. The day view
// rolling over at the zone midnight is the behaviour the tick serves; one case per zone shape.
import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { tick } from '../../../auth/__tests__/fakeServer';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { useMinuteTick } from '../useCalendarTodayIso';
import { mountCalendar, resetCalendarStore } from './calendarFocus.harness';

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

const CASES = [
  { zone: 'UTC (GMT+0)', from: '2026-12-11T23:55:00.000Z', to: '2026-12-12T00:05:00.000Z' },
  { zone: 'PST (GMT-8)', from: '2026-12-12T07:55:00.000Z', to: '2026-12-12T08:05:00.000Z' },
  { zone: 'WIB (GMT+7)', from: '2026-12-11T16:55:00.000Z', to: '2026-12-11T17:05:00.000Z' },
];

function TickProbe() {
  const minuteTick = useMinuteTick();
  return <p>{minuteTick}</p>;
}

describe('the minute tick', () => {
  it('changes when the clock crosses a minute, without user action', async () => {
    const restore = clampMinuteInterval();
    setSystemTime(new Date('2026-12-11T23:59:30.000Z'));
    try {
      render(<TickProbe />);
      const before = screen.getByText(/^\d+$/).textContent;
      setSystemTime(new Date('2026-12-12T00:01:30.000Z'));
      await waitFor(
        () => expect(screen.getByText(/^\d+$/).textContent).not.toBe(before),
        { timeout: 4000 }
      );
    } finally {
      restore();
    }
  });

  for (const c of CASES) {
    it(`the day view rolls over at the zone midnight: ${c.zone}`, async () => {
      const restore = clampMinuteInterval();
      setSystemTime(new Date(c.from));
      try {
        resetCalendarStore('');
        mountCalendar({});
        await screen.findByRole('button', { name: /New Event/i });
        act(() => useCalendarUiStore.setState({ primaryTimezone: c.zone, viewMode: 'day' }));

        expect(screen.getByRole('heading', { level: 1, name: 'Fri, Dec 11' })).toBeTruthy();
        setSystemTime(new Date(c.to));
        await waitFor(
          () => expect(screen.getByRole('heading', { level: 1, name: 'Sat, Dec 12' })).toBeTruthy(),
          { timeout: 4000 }
        );
      } finally {
        restore();
      }
    });
  }
});
