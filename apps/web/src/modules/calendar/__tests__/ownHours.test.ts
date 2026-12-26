import { describe, expect, test } from 'bun:test';
import { profileHoursIn } from '../useOwnHours';
import { hourOptions, nextHours } from '../workingHoursPick';

const NOW = new Date('2026-12-15T12:00:00Z');
const day = (start: string, end: string) => ({ days: [1, 2, 3, 4, 5], start, end });

describe('profileHoursIn', () => {
  test('reads profile hours in the calendar zone', () => {
    expect(profileHoursIn(day('07:00', '16:00'), 'Asia/Jakarta', 'Asia/Jakarta', NOW)).toEqual({ start: 7, end: 16 });
    // 09:00–17:00 in Singapore is 08:00–16:00 in Jakarta.
    expect(profileHoursIn(day('09:00', '17:00'), 'Asia/Singapore', 'Asia/Jakarta', NOW)).toEqual({ start: 8, end: 16 });
    expect(profileHoursIn(day('08:15', '17:45'), null, 'UTC', NOW)).toEqual({ start: 8.25, end: 17.75 });
  });

  test('gives nothing without hours, for an unknown zone, or across midnight', () => {
    expect(profileHoursIn(null, 'UTC', 'UTC', NOW) === null).toBe(true);
    expect(profileHoursIn(day('09:00', '17:00'), 'Nowhere/Land', 'UTC', NOW) === null).toBe(true);
    expect(profileHoursIn(day('09:00', '17:00'), 'America/Los_Angeles', 'Asia/Jakarta', NOW) === null).toBe(true);
  });
});

describe('nextHours', () => {
  test('keeps the length of the day when the start moves to or past the end', () => {
    expect(nextHours({ start: 9, end: 18 }, { start: 20 })).toEqual({ start: 20, end: 24 });
    expect(nextHours({ start: 9, end: 17 }, { start: 10 })).toEqual({ start: 10, end: 17 });
    expect(nextHours({ start: 9, end: 12 }, { start: 12 })).toEqual({ start: 12, end: 15 });
  });
});

describe('hourOptions', () => {
  test('steps by half hours and keeps an odd current value', () => {
    expect(hourOptions(8, 9).map((o) => o.label)).toEqual(['08:00', '08:30', '09:00']);
    expect(hourOptions(8, 9, 8.25).map((o) => o.label)).toEqual(['08:00', '08:15', '08:30', '09:00']);
  });
});
