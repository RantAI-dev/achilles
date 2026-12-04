// W2-7 acceptance: local time and working hours on the profile card. Written by the lead before the
// build; do not edit to make them pass.
import { describe, expect, it } from 'bun:test';
import { formatWorkingHours, localTimeIn, offsetFromViewer, workingState } from '../workingHours';

const WEEKDAYS_9_TO_5 = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };

describe('localTimeIn', () => {
  it('reads the wall clock and ISO weekday in the zone', () => {
    // Friday 2026-12-04 02:05 UTC is 09:05 in Jakarta (UTC+7).
    expect(localTimeIn('Asia/Jakarta', new Date('2026-12-04T02:05:00Z'))).toEqual({ time: '09:05', weekday: 5, minutes: 545 });
    // The same instant is still Thursday evening in Los Angeles.
    expect(localTimeIn('America/Los_Angeles', new Date('2026-12-04T02:05:00Z'))?.weekday).toBe(4);
  });

  it('returns null for a zone the runtime does not know', () => {
    expect(localTimeIn('Mars/Olympus', new Date('2026-12-04T02:05:00Z'))).toBeNull();
  });
});

describe('workingState', () => {
  it('includes the start and excludes the end', () => {
    expect(workingState(WEEKDAYS_9_TO_5, 'Asia/Jakarta', new Date('2026-12-04T02:00:00Z'))).toBe('working');
    expect(workingState(WEEKDAYS_9_TO_5, 'Asia/Jakarta', new Date('2026-12-04T01:59:00Z'))).toBe('off_hours');
    expect(workingState(WEEKDAYS_9_TO_5, 'Asia/Jakarta', new Date('2026-12-04T09:59:00Z'))).toBe('working');
    expect(workingState(WEEKDAYS_9_TO_5, 'Asia/Jakarta', new Date('2026-12-04T10:00:00Z'))).toBe('off_hours');
  });

  it('is day_off on a day outside the working days, whatever the hour', () => {
    // Saturday 2026-12-05 10:00 in Jakarta.
    expect(workingState(WEEKDAYS_9_TO_5, 'Asia/Jakarta', new Date('2026-12-05T03:00:00Z'))).toBe('day_off');
  });

  it('follows daylight saving time', () => {
    // New York: Friday 2026-03-06 is EST (UTC-5), Monday 2026-03-09 is EDT (UTC-4).
    expect(workingState(WEEKDAYS_9_TO_5, 'America/New_York', new Date('2026-03-06T13:30:00Z'))).toBe('off_hours');
    expect(workingState(WEEKDAYS_9_TO_5, 'America/New_York', new Date('2026-03-09T13:30:00Z'))).toBe('working');
  });

  it('treats 24:00 as the end of the day', () => {
    const allDay = { days: [5], start: '00:00', end: '24:00' };
    expect(workingState(allDay, 'UTC', new Date('2026-12-04T23:59:00Z'))).toBe('working');
    expect(workingState(allDay, 'UTC', new Date('2026-12-04T00:00:00Z'))).toBe('working');
  });

  it('is unknown without hours, without a zone, or with a zone the runtime does not know', () => {
    const now = new Date('2026-12-04T02:00:00Z');
    expect(workingState(null, 'Asia/Jakarta', now)).toBe('unknown');
    expect(workingState(WEEKDAYS_9_TO_5, null, now)).toBe('unknown');
    expect(workingState(WEEKDAYS_9_TO_5, 'Mars/Olympus', now)).toBe('unknown');
  });
});

describe('formatWorkingHours', () => {
  it('collapses runs of three or more days', () => {
    expect(formatWorkingHours({ days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' })).toBe('Mon–Fri · 09:00–18:00');
    expect(formatWorkingHours({ days: [1, 2, 3, 5], start: '09:00', end: '18:00' })).toBe('Mon–Wed, Fri · 09:00–18:00');
    expect(formatWorkingHours({ days: [6, 7], start: '10:00', end: '14:00' })).toBe('Sat, Sun · 10:00–14:00');
    expect(formatWorkingHours({ days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '24:00' })).toBe('Every day · 00:00–24:00');
  });

  it('is empty without hours', () => {
    expect(formatWorkingHours(null)).toBe('');
    expect(formatWorkingHours(undefined)).toBe('');
  });
});

describe('offsetFromViewer', () => {
  it('gives minutes ahead (positive) or behind (negative), half hours included', () => {
    const now = new Date('2026-12-04T02:00:00Z');
    expect(offsetFromViewer('Asia/Jakarta', 'Europe/London', now)).toBe(420);
    expect(offsetFromViewer('Asia/Kolkata', 'Asia/Jakarta', now)).toBe(-90);
    expect(offsetFromViewer('Asia/Jakarta', 'Asia/Jakarta', now)).toBe(0);
  });

  it('is null when either zone is unknown', () => {
    expect(offsetFromViewer('Mars/Olympus', 'UTC', new Date())).toBeNull();
  });
});
