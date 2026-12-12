// The calendar view store starts with no day picked — the Calendar then follows the zone's today —
// and a persona switch or demo reset returns to that no-pick state, not to a written day.
import { describe, expect, it } from 'bun:test';
import { resetAllStores } from '../resetRegistry';
import { useCalendarUiStore } from '../calendarUiStore';

describe('the calendar view store default and reset', () => {
  it('starts with no day picked', () => {
    resetAllStores();
    expect(useCalendarUiStore.getState().selectedDate).toBe('');
  });

  it('a reset returns to no pick; the persisted zone preference stays', () => {
    useCalendarUiStore.setState({ selectedDate: '2026-12-15', primaryTimezone: 'PST (GMT-8)' });
    resetAllStores();
    expect(useCalendarUiStore.getState().selectedDate).toBe('');
    expect(useCalendarUiStore.getState().primaryTimezone).toBe('PST (GMT-8)');
  });
});
