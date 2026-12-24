// A quick draft handed to the full form keeps its length and its calendar.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen } from '@testing-library/react';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { installLayoutStubs, mountView, restoreLayoutStubs, teamBusyHandlers } from './calendarFullDay.harness';
import { openAllHours } from './openAllHours';

beforeEach(() => {
  installLayoutStubs();
  openAllHours();
});
afterEach(() => {
  cleanup();
  restoreLayoutStubs();
});

describe('create prefill', () => {
  it('opens the form with the draft’s 2.5 hours and the team calendar', async () => {
    await mountView('day', '2026-12-15', { handlers: teamBusyHandlers([]) });
    act(() => useCalendarUiStore.getState().openCreateEventModal({ date: '2026-12-15', startHour: 9, durationHours: 2.5, layer: 'team' }));
    expect((await screen.findByRole('combobox', { name: 'Event duration' })).textContent).toContain('2.5 hours');
    expect(screen.getByRole('combobox', { name: 'Calendar layer' }).textContent).toContain('Team Sync');
  });
});
