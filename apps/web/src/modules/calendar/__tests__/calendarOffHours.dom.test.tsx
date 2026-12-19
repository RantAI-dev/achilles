// Off-hours fold away in the Day and Week grids, and each person can set their own working hours.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { resetAllStores } from '../../../store/resetRegistry';
import { STORAGE_KEY, useWorkHoursStore, type WorkHoursPrefs } from '../workHoursPrefs';
import userEvent from '@testing-library/user-event';
import {
  installLayoutStubs,
  mountView,
  restoreLayoutStubs,
  scroller,
  settingsHandler,
  timedEvent,
} from './calendarFullDay.harness';
import { WorkingHoursRow } from '../WorkingHoursRow';
import { ME } from '../../../auth/__tests__/fakeServer';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { PERSON } from './calendarFocus.harness';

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

  it('keeps the scroll position when opening a run shrinks the stretched hours', async () => {
    const user = userEvent.setup();
    const savedObserver = globalThis.ResizeObserver;
    const savedClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')!;
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    // Taller than nine 72 px hours, so the folded grid stretches and Show changes the hour height.
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 1000 });
    try {
      await mountView('day', '2026-12-15', {
        events: [standup],
        handlers: { 'GET /v1/calendar/settings': settingsHandler('09:00', '18:00') },
      });
      await screen.findByText('Standup');
      const stretched = screen.getByText('Standup').closest('button')!.style.top;
      await user.click(screen.getAllByRole('button', { name: 'Show 00:00–09:00' })[0]);
      await screen.findByRole('button', { name: 'Fold 00:00–09:00' });
      expect(stretched).not.toBe(`${32 + 72 + 2}px`);
      expect(scroller('day').scrollTop).toBe(0);
    } finally {
      globalThis.ResizeObserver = savedObserver;
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', savedClientHeight);
    }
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
      aside: <WorkingHoursRow live company={COMPANY} />,
    });
    await screen.findByText('Standup');
    await user.click(screen.getByRole('button', { name: /^Working hours: 09:00 to 18:00/ }));
    await user.click(await screen.findByRole('combobox', { name: 'Start' }));
    await user.click(await screen.findByRole('option', { name: '06:00' }));
    await screen.findByText('Early gym');
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Show 00:00–06:00' }).length).toBeGreaterThan(0));
    await user.click(screen.getByRole('button', { name: /^Use company hours/ }));
    await waitFor(() => expect(screen.queryByText('Early gym') === null).toBe(true));
    // Back on the company hours the row says so, and nothing personal is stored any more.
    expect(screen.getByRole('button', { name: /^Working hours: 09:00 to 18:00/ })).toBeTruthy();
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

/** The directory with the caller's profile hours, as an admin set them in the member profile. */
const directoryWith = (workingHours: Record<string, unknown> | null, timeZone = 'UTC') => () =>
  Response.json({
    data: [
      { id: ME.user.id, displayName: ME.user.displayName, email: ME.user.email, role: 'owner', managerId: null, teamIds: [], workingHours, timeZone },
    ],
    nextCursor: null,
  });

describe('personal working hours', () => {
  it('start from the hours on the person\'s profile, not the company hours', async () => {
    const user = userEvent.setup();
    await mountView('day', '2026-12-15', {
      events: [early, standup],
      handlers: {
        'GET /v1/calendar/settings': settingsHandler('09:00', '18:00'),
        'GET /v1/contacts/directory': directoryWith({ days: [1, 2, 3, 4, 5], start: '06:00', end: '15:00' }),
      },
      aside: <WorkingHoursRow live company={COMPANY} />,
    });
    await screen.findByText('Early gym');
    await user.click(await screen.findByRole('button', { name: /^Working hours: 06:00 to 15:00/ }));
    expect(await screen.findByText('Following your profile hours')).toBeTruthy();
    expect(window.localStorage.getItem(STORAGE_KEY) === null).toBe(true);
  });

  it('decide the event form warning, also while another person\'s calendar is open', async () => {
    const own = { hours: { start: 6, end: 15 }, folded: { early: true, late: true } };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ [ME.user.id]: own }));
    resetAllStores();
    const profile = { workingHours: { days: [1, 2, 3, 4, 5], start: '11:00', end: '20:00' }, timeZone: 'UTC' };
    await mountView('day', '2026-12-15', {
      handlers: {
        'GET /v1/calendar/settings': settingsHandler('09:00', '18:00'),
        'GET /v1/contacts/directory': () =>
          Response.json({ data: [{ id: PERSON, displayName: 'Chris Morgan', email: 'c@test', role: 'member', managerId: null, teamIds: [], ...profile }], nextCursor: null }),
      },
    });
    expect((await screen.findAllByRole('button', { name: 'Show 00:00–06:00' })).length).toBeGreaterThan(0);
    act(() => useCalendarUiStore.getState().viewUserCalendar(PERSON));
    // Their grid folds around the hours on their profile, not the caller's or the company's.
    expect((await screen.findAllByRole('button', { name: 'Show 00:00–11:00' })).length).toBeGreaterThan(0);

    const open = (startHour: number) => act(() => useCalendarUiStore.getState().openCreateEventModal({ date: '2026-12-15', startHour }));
    open(7);
    await screen.findByRole('combobox', { name: 'Start time' });
    expect(screen.queryByText('This time is outside your working hours.') === null).toBe(true);
    open(16);
    expect(await screen.findByText('This time is outside your working hours.')).toBeTruthy();
  });

  it('offer half hours, so a company day of 08:30 to 17:30 shows and can be picked back', async () => {
    const user = userEvent.setup();
    await mountView('day', '2026-12-15', {
      events: [standup],
      handlers: { 'GET /v1/calendar/settings': settingsHandler('08:30', '17:30') },
      aside: <WorkingHoursRow live company={{ ...COMPANY, workStartHour: 8.5, workEndHour: 17.5 }} />,
    });
    await screen.findByText('Standup');
    await user.click(screen.getByRole('button', { name: /^Working hours: 08:30 to 17:30/ }));
    const start = await screen.findByRole('combobox', { name: 'Start' });
    expect(start.textContent).toContain('08:30');
    await user.click(start);
    await user.click(await screen.findByRole('option', { name: '07:30' }));
    await screen.findByRole('button', { name: /^Working hours: 07:30 to 17:30/ });
    const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}') as Record<string, WorkHoursPrefs>;
    expect(stored[ME.user.id]?.hours).toEqual({ start: 7.5, end: 17.5 });

    // Picking the company start again goes back to following the company.
    await user.click(screen.getByRole('combobox', { name: 'Start' }));
    await user.click(await screen.findByRole('option', { name: '08:30' }));
    expect(await screen.findByText('Following company hours')).toBeTruthy();
  });

  it('only offers end times after the start', async () => {
    const user = userEvent.setup();
    await mountView('day', '2026-12-15', {
      events: [standup],
      handlers: { 'GET /v1/calendar/settings': settingsHandler('09:00', '18:00') },
      aside: <WorkingHoursRow live company={COMPANY} />,
    });
    await screen.findByText('Standup');
    await user.click(screen.getByRole('button', { name: /^Working hours: 09:00 to 18:00/ }));
    await user.click(await screen.findByRole('combobox', { name: 'End' }));
    const ends = (await screen.findAllByRole('option')).map((o) => o.textContent?.trim());
    expect(ends[0]).toBe('09:30');
    expect(ends.includes('09:00') || ends.includes('04:00')).toBe(false);
  });
});

describe('saved personal hours', () => {
  it('survive a store reset (persona switch, logout, 401)', () => {
    const saved = { hours: { start: 6, end: 15 }, folded: { early: true, late: true } };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ alex: saved }));
    resetAllStores();
    expect(useWorkHoursStore.getState().byUser.alex).toEqual(saved);
  });
});
