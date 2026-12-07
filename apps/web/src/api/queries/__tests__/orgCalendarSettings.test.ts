// The server's calendar settings (ISO weekdays, `HH:MM`, `monday | sunday`) mapped to the shape the
// Tasks, Base, Meetings and sidebar date pickers draw (JS weekdays, hours, `1 | 0`).
import { describe, expect, it } from 'bun:test';
import { toOrgCalendarSettings } from '../useCalendar';

describe('toOrgCalendarSettings', () => {
  it('maps ISO Sunday to JS Sunday and half hours to fractions', () => {
    const out = toOrgCalendarSettings(
      {
        workingHours: { days: [1, 2, 3, 4, 7], start: '08:30', end: '17:00' },
        weekStartsOn: 'sunday',
        defaultTimeZone: 'Asia/Jakarta',
        updatedAt: null,
      },
      [{ id: 'h1', occursOn: '2026-12-25', name: 'National Holiday', kind: 'public', createdAt: '', updatedAt: '' }]
    );
    expect(out).toEqual({
      workingDays: [0, 1, 2, 3, 4],
      workStartHour: 8.5,
      workEndHour: 17,
      weekStartsOn: 0,
      holidays: [{ id: 'h1', date: '2026-12-25', name: 'National Holiday', kind: 'public' }],
    });
  });

  it('falls back to the server defaults before anything loads', () => {
    expect(toOrgCalendarSettings(undefined, undefined)).toEqual({
      workingDays: [1, 2, 3, 4, 5],
      workStartHour: 9,
      workEndHour: 18,
      weekStartsOn: 1,
      holidays: [],
    });
  });
});
