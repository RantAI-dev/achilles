// A notification for an event inside a folded run opens that run, so the event has a block and its
// popover opens; folding the run again puts the saved choice back.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { tick } from '../../../auth/__tests__/fakeServer';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { resetAllStores } from '../../../store/resetRegistry';
import { STORAGE_KEY } from '../workHoursPrefs';
import { eventRow, mountCalendar, ready, resetCalendarStore } from './calendarFocus.harness';

const EARLY = '0193b2c4-0000-7000-8000-0000000000e7';

beforeEach(() => {
  window.localStorage.removeItem(STORAGE_KEY);
  resetAllStores();
  resetCalendarStore('2026-12-21');
});

afterEach(async () => {
  cleanup();
  await tick(10);
});

describe('focus into a folded run', () => {
  it('opens the run that holds the focused event and opens its popover', async () => {
    const row = eventRow({
      id: EARLY,
      title: 'Early vendor call',
      startAt: '2026-12-15T07:00:00.000Z',
      endAt: '2026-12-15T07:30:00.000Z',
      startLocal: '2026-12-15T07:00:00',
      durationMinutes: 30,
    });
    mountCalendar({ events: [row], eventsById: { [EARLY]: row } });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(EARLY, null));

    expect(await screen.findByRole('button', { name: 'Edit' }, { timeout: 4000 })).toBeTruthy();
    expect(screen.getAllByText('Early vendor call').length).toBeGreaterThan(0);

    // Fold puts the saved choice back: the run folds again and the saved folds are untouched.
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: 'Fold 00:00–09:00' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Early vendor call/ }) === null).toBe(true));
    expect(window.localStorage.getItem(STORAGE_KEY) === null).toBe(true);
  });
});
