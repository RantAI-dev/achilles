import { describe, expect, test } from 'bun:test';
import { calendarTitle, isoWeekNumber, shownWeekNumber } from '../calendarTitle';

describe('isoWeekNumber', () => {
  test('counts ISO weeks, including the ones that cross a year', () => {
    expect(isoWeekNumber('2026-12-18')).toBe(51);
    expect(isoWeekNumber('2026-01-01')).toBe(1);
    expect(isoWeekNumber('2027-01-01')).toBe(53);
    expect(isoWeekNumber('2027-01-04')).toBe(1);
    expect(isoWeekNumber('2024-12-30')).toBe(1);
  });
});

describe('shownWeekNumber', () => {
  const sundayFirst = ['2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19'];
  test('reads the shown week from its Thursday, whichever day is selected', () => {
    expect(shownWeekNumber(sundayFirst, '2026-12-13')).toBe(51);
    expect(shownWeekNumber(sundayFirst, '2026-12-19')).toBe(51);
  });
  test('falls back to the selected day when the week has no Thursday', () => {
    expect(shownWeekNumber([], '2026-12-13')).toBe(50);
  });
});

describe('calendarTitle', () => {
  test('names the month for a week inside one month', () => {
    expect(calendarTitle('week', '2026-12-18', ['2026-12-14', '2026-12-18'])).toBe('December 2026');
  });
  test('names both months for a week that spans two', () => {
    expect(calendarTitle('week', '2026-11-30', ['2026-11-30', '2026-12-06'])).toBe('Nov – Dec 2026');
    expect(calendarTitle('week', '2026-12-31', ['2026-12-28', '2027-01-03'])).toBe('Dec 2026 – Jan 2027');
  });
  test('writes the date for Day and Rooms', () => {
    expect(calendarTitle('day', '2026-12-18', [])).toBe('Fri, Dec 18');
    expect(calendarTitle('rooms', '2026-12-18', [])).toBe('Fri, Dec 18');
    expect(calendarTitle('month', '2026-12-18', [])).toBe('December 2026');
  });
});
