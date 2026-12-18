// Off-hours fold away in the Day and Week grids, and each person can set their own working hours.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { resetAllStores } from '../../../store/resetRegistry';
import { STORAGE_KEY, useWorkHoursStore, type WorkHoursPrefs } from '../workHoursPrefs';
import userEvent from '@testing-library/user-event';
import {
  installLayoutStubs,
  mountView,
  restoreLayoutStubs,
  settingsHandler,
  timedEvent,
} from './calendarFullDay.harness';
import { WorkingHoursRow } from '../WorkingHoursRow';

const COMPANY = { workStartHour: 9, workEndHour: 18, workingDays: [1, 2, 3, 4, 5] };

beforeEach(() => {
  window.localStorage.removeItem(STORAGE_KEY);
  resetAllStores();
  installLayoutStubs();
});

afterEach(() => {
  cleanup();
  restoreLayoutStubs();
});

const early = timedEvent('ev-gym', 'Early gym', '2026-12-15T06:00:00.000Z', '2026-12-15T07:00:00.000Z');
const standup = timedEvent('ev-standup', 'Standup', '2026-12-15T10:00:00.000Z', '2026-12-15T10:30:00.000Z');

describe('folded off-hours', () => {
  it('folds the hours outside work into rows that count their events and open on a click', async () => {
    const user = userEvent.setup();
    await mountView('day', '2026-12-15', {
      events: [early, standup],
      handlers: { 'GET /v1/calendar/settings': settingsHandler('09:00', '18:00') },
    });
    await screen.findByText('Standup');
    expect(screen.queryByText('Early gym') === null).toBe(true);
    // The hour column and every day column offer the same way in.
    expect(screen.getAllByRole('button', { name: 'Show 18:00–24:00' }).length).toBeGreaterThan(0);

    await user.click(screen.getByRole('button', { name: '1 event at 00:00–09:00. Show' }));
    await screen.findByText('Early gym');
    expect(screen.queryAllByRole('button', { name: 'Show 00:00–09:00' })).toHaveLength(0);
    // Focus lands on the event the pill promised, not on the page body.
    await waitFor(() => expect(document.activeElement?.getAttribute('data-entry-id')).toBe('ev-gym'));
  });

  it('folds an open run again from the hour column and saves the choice', async () => {
    const user = userEvent.setup();
    await mountView('day', '2026-12-15', {
      events: [early, standup],
      handlers: { 'GET /v1/calendar/settings': settingsHandler('09:00', '18:00') },
    });
    await screen.findByText('Standup');
    await user.click(screen.getAllByRole('button', { name: 'Show 00:00–09:00' })[0]);
    await screen.findByText('Early gym');
    const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}');
    expect(Object.values(stored).some((p) => (p as WorkHoursPrefs).folded.early === false)).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Fold 00:00–09:00' }));
    await waitFor(() => expect(screen.queryByText('Early gym') === null).toBe(true));
  });

  it('moves the Day view keyboard through the hours of an opened run', async () => {
    const user = userEvent.setup();
    await mountView('day', '2026-12-15', {
      events: [standup],
      handlers: { 'GET /v1/calendar/settings': settingsHandler('09:00', '18:00') },
    });
    await screen.findByText('Standup');
    await user.click(screen.getAllByRole('button', { name: 'Show 00:00–09:00' })[0]);
    const nine = await screen.findByRole('button', { name: /at 09:00$/ });
    nine.focus();
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement?.getAttribute('aria-label') ?? '').toMatch(/at 08:00$/);
  });

  it('folds around the hours a person picks instead of the company hours', async () => {
    const user = userEvent.setup();
    await mountView('day', '2026-12-15', {
      events: [early, standup],
      handlers: { 'GET /v1/calendar/settings': settingsHandler('09:00', '18:00') },
      aside: <WorkingHoursRow company={COMPANY} />,
    });
    await screen.findByText('Standup');
    await user.click(screen.getByRole('button', { name: /^Working hours: 09:00 to 18:00/ }));
    await user.click(await screen.findByRole('combobox', { name: 'Start' }));
    await user.click(await screen.findByRole('option', { name: '06:00' }));
    await screen.findByText('Early gym');
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Show 00:00–06:00' }).length).toBeGreaterThan(0));
    await user.click(screen.getByRole('button', { name: /^Use company hours/ }));
    await waitFor(() => expect(screen.queryByText('Early gym')).toBeNull());
  });
});

describe('saved folds', () => {
  const saved = { hours: null, folded: { early: false, late: true } };

  it('reads them back after a store reset (persona switch, logout, 401) instead of dropping them', () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ alex: saved }));
    resetAllStores();
    expect(useWorkHoursStore.getState().byUser.alex).toEqual(saved);
    useWorkHoursStore.getState().update('taylor', (p) => p);
    expect(Object.keys(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}')).sort()).toEqual(['alex', 'taylor']);
  });

  it('drops a stored entry that is not well formed, so the grid falls back to the defaults', () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ alex: saved, broken: { hours: null }, odd: { hours: { start: 18, end: 9 }, folded: { early: true, late: true } } })
    );
    resetAllStores();
    expect(Object.keys(useWorkHoursStore.getState().byUser)).toEqual(['alex']);
  });
});
