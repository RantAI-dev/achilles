import { describe, expect, it } from 'bun:test';
import type { CalendarEvent } from '../../types/achilles';
import {
  addDays,
  clampEventSlot,
  DEFAULT_PRIMARY_TIMEZONE,
  DEFAULT_SECONDARY_TIMEZONE,
  DURATION_OPTIONS,
  getDurationOptions,
  getRoomConflicts,
  getStartTimeOptions,
  getSecondaryTimezoneChoices,
  getTimezoneGmtLabel,
  getTimezoneIana,
  getTimezoneShortLabel,
  getTodayIso,
  getWeekDates,
  parseIsoDate,
  PRIMARY_TIMEZONE_OPTIONS,
  TIMEZONE_IANA_NAMES,
  TIMEZONE_UTC_OFFSETS,
  toIsoDate,
} from '../schedule';

function makeEvent(overrides: Partial<CalendarEvent> & Pick<CalendarEvent, 'id'>): CalendarEvent {
  return {
    title: 'Event',
    layer: 'personal',
    date: '2026-12-02',
    dayIndex: 2,
    startHour: 10,
    durationHours: 1,
    attendeeIds: [],
    color: 'blue',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Date math
// ---------------------------------------------------------------------------

describe('parseIsoDate and toIsoDate', () => {
  it('parses an ISO date into a local-calendar Date at noon', () => {
    const d = parseIsoDate('2026-12-02');
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(11);
    expect(d.getDate()).toBe(2);
    expect(d.getHours()).toBe(12);
  });

  it('round-trips a leap day', () => {
    expect(toIsoDate(parseIsoDate('2028-02-29'))).toBe('2028-02-29');
  });

  it('formats single-digit months and days with zero padding', () => {
    expect(toIsoDate(new Date(2026, 0, 5))).toBe('2026-01-05');
  });

  it('falls back to today for a malformed ISO string', () => {
    expect(toIsoDate(parseIsoDate('not-a-date'))).toBe(getTodayIso());
    expect(toIsoDate(parseIsoDate('2026-1-5'))).toBe(getTodayIso());
  });

  it('trims surrounding whitespace before parsing', () => {
    expect(toIsoDate(parseIsoDate('  2026-12-02  '))).toBe('2026-12-02');
  });
});

describe('addDays', () => {
  it('crosses a year boundary', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('crosses a month boundary backwards', () => {
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('respects leap years', () => {
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2027-02-28', 1)).toBe('2027-03-01');
  });

  it('returns the same date for a zero delta', () => {
    expect(addDays('2026-12-02', 0)).toBe('2026-12-02');
  });
});

describe('getWeekDates', () => {
  it('starts on Monday by default and returns seven consecutive days', () => {
    // 2026-12-02 is a Wednesday.
    expect(getWeekDates('2026-12-02')).toEqual([
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
      '2026-12-06',
    ]);
  });

  it('treats a Sunday anchor as the last day of the Monday-start week', () => {
    const dates = getWeekDates('2026-12-06', 1);
    expect(dates[0]).toBe('2026-11-30');
    expect(dates[6]).toBe('2026-12-06');
  });

  it('starts on Sunday when weekStartsOn is 0', () => {
    expect(getWeekDates('2026-12-02', 0)).toEqual([
      '2026-11-29',
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
    ]);
  });

  it('keeps a Sunday anchor as the first day of a Sunday-start week', () => {
    const dates = getWeekDates('2026-11-29', 0);
    expect(dates[0]).toBe('2026-11-29');
    expect(dates[6]).toBe('2026-12-05');
  });
});

// ---------------------------------------------------------------------------
// Timezone helpers and constants
// ---------------------------------------------------------------------------

describe('timezone defaults and constants', () => {
  it('defaults the primary timezone to WIB and secondary to none', () => {
    expect(DEFAULT_PRIMARY_TIMEZONE).toBe('WIB (GMT+7)');
    expect(DEFAULT_SECONDARY_TIMEZONE).toBe('none');
  });

  it('stores signed UTC offsets for each timezone', () => {
    expect(TIMEZONE_UTC_OFFSETS['WIB (GMT+7)']).toBe(7);
    expect(TIMEZONE_UTC_OFFSETS['UTC (GMT+0)']).toBe(0);
    expect(TIMEZONE_UTC_OFFSETS['PST (GMT-8)']).toBe(-8);
  });

  it('lists six primary timezone options with matching value and label', () => {
    expect(PRIMARY_TIMEZONE_OPTIONS).toHaveLength(6);
    for (const opt of PRIMARY_TIMEZONE_OPTIONS) {
      expect(opt.label).toBe(opt.value);
    }
  });

  it('maps each TimezoneId to its IANA zone name', () => {
    expect(TIMEZONE_IANA_NAMES).toEqual({
      'WIB (GMT+7)': 'Asia/Jakarta',
      'WITA (GMT+8)': 'Asia/Makassar',
      'WIT (GMT+9)': 'Asia/Jayapura',
      'SGT (GMT+8)': 'Asia/Singapore',
      'UTC (GMT+0)': 'UTC',
      'PST (GMT-8)': 'America/Los_Angeles',
    });
    expect(getTimezoneIana('WIB (GMT+7)')).toBe('Asia/Jakarta');
    expect(getTimezoneIana('PST (GMT-8)')).toBe('America/Los_Angeles');
  });
});

describe('getTimezoneShortLabel and getTimezoneGmtLabel', () => {
  it('returns the short code before the GMT suffix', () => {
    expect(getTimezoneShortLabel('WIB (GMT+7)')).toBe('WIB');
    expect(getTimezoneShortLabel('PST (GMT-8)')).toBe('PST');
  });

  it('formats positive, zero and negative offsets', () => {
    expect(getTimezoneGmtLabel('WIB (GMT+7)')).toBe('GMT+7');
    expect(getTimezoneGmtLabel('UTC (GMT+0)')).toBe('GMT+0');
    expect(getTimezoneGmtLabel('PST (GMT-8)')).toBe('GMT-8');
  });
});

describe('getSecondaryTimezoneChoices', () => {
  it('excludes the primary timezone from the secondary choices', () => {
    const choices = getSecondaryTimezoneChoices('WIB (GMT+7)');
    expect(choices).toHaveLength(5);
    expect(choices.some((c) => c.value === 'WIB (GMT+7)')).toBe(false);
  });

  it('keeps every other timezone available', () => {
    const values = getSecondaryTimezoneChoices('UTC (GMT+0)').map((c) => c.value);
    expect(values).toContain('WIB (GMT+7)');
    expect(values).toContain('PST (GMT-8)');
    expect(values).not.toContain('UTC (GMT+0)');
  });
});

// ---------------------------------------------------------------------------
// Slot clamping
// ---------------------------------------------------------------------------

describe('clampEventSlot', () => {
  it('leaves an in-range slot unchanged', () => {
    expect(clampEventSlot(10, 1)).toEqual({ startHour: 10, durationHours: 1 });
  });

  it('moves a start before work hours to the work start', () => {
    expect(clampEventSlot(7, 1)).toEqual({ startHour: 9, durationHours: 1 });
  });

  it('pulls a late start back so at least half an hour fits', () => {
    expect(clampEventSlot(17.8, 2)).toEqual({ startHour: 17.5, durationHours: 0.5 });
  });

  it('shortens a duration that runs past work end', () => {
    expect(clampEventSlot(16, 4)).toEqual({ startHour: 16, durationHours: 2 });
  });

  it('raises a duration below thirty minutes to thirty minutes', () => {
    expect(clampEventSlot(10, 0.1)).toEqual({ startHour: 10, durationHours: 0.5 });
  });

  it('uses the work start and one hour when inputs are not finite', () => {
    expect(clampEventSlot(Number.NaN, 2)).toEqual({ startHour: 9, durationHours: 2 });
    expect(clampEventSlot(10, Number.NaN)).toEqual({ startHour: 10, durationHours: 1 });
  });

  it('honours custom work bounds', () => {
    expect(clampEventSlot(8, 3, 8, 12)).toEqual({ startHour: 8, durationHours: 3 });
    expect(clampEventSlot(11, 3, 8, 12)).toEqual({ startHour: 11, durationHours: 1 });
  });
});

// ---------------------------------------------------------------------------
// Start-time and duration option lists (the event form must offer the stored
// values exactly, so an untouched save never moves or shortens the event)
// ---------------------------------------------------------------------------

describe('getStartTimeOptions', () => {
  it('offers the whole day in half-hour steps, not only working hours', () => {
    const options = getStartTimeOptions(9, 18);
    expect(options).toHaveLength(48);
    expect(options[0]).toEqual({ value: '0', label: '00:00' });
    expect(options[options.length - 1]).toEqual({ value: '23.5', label: '23:30' });
    expect(options.map((o) => o.value)).toContain('7');
    expect(options.map((o) => o.value)).toContain('23.5');
  });

  it('adds an off-step stored start such as 23:31 in sorted position', () => {
    const options = getStartTimeOptions(9, 18, 23 + 31 / 60);
    expect(options).toHaveLength(49);
    expect(options[options.length - 1]).toEqual({ value: String(1411 / 60), label: '23:31' });
  });

  it('adds a stored start before working hours such as 07:15', () => {
    const options = getStartTimeOptions(9, 18, 7.25);
    expect(options).toHaveLength(49);
    const idx = options.findIndex((o) => o.value === '7.25');
    expect(options[idx]).toEqual({ value: '7.25', label: '07:15' });
    expect(options[idx - 1].value).toBe('7');
    expect(options[idx + 1].value).toBe('7.5');
  });

  it('does not duplicate a stored start that is already on a half-hour step', () => {
    const options = getStartTimeOptions(9, 18, 10.5);
    expect(options).toHaveLength(48);
    expect(options.filter((o) => o.value === '10.5')).toHaveLength(1);
  });
});

describe('getDurationOptions', () => {
  it('offers the usual lengths plus 3, 4, 6 and 8 hours', () => {
    const options = getDurationOptions();
    expect(options.map((o) => o.value)).toEqual(['0.5', '1', '1.5', '2', '3', '4', '6', '8']);
    expect(options.map((o) => o.label)).toEqual([
      '30 min',
      '1 hour',
      '1.5 hours',
      '2 hours',
      '3 hours',
      '4 hours',
      '6 hours',
      '8 hours',
    ]);
    expect(DURATION_OPTIONS.map((o) => o.value)).toEqual(options.map((o) => o.value));
  });

  it('adds a stored length that is none of the usual ones, such as 45 minutes', () => {
    const options = getDurationOptions(0.75);
    expect(options).toHaveLength(9);
    const idx = options.findIndex((o) => o.value === '0.75');
    expect(options[idx]).toEqual({ value: '0.75', label: '45 min' });
    expect(options[idx - 1].value).toBe('0.5');
    expect(options[idx + 1].value).toBe('1');
  });

  it('does not duplicate a stored length that is already offered', () => {
    const options = getDurationOptions(3);
    expect(options).toHaveLength(8);
    expect(options.filter((o) => o.value === '3')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Room conflicts
// ---------------------------------------------------------------------------

describe('getRoomConflicts', () => {
  const events: CalendarEvent[] = [
    makeEvent({ id: 'ev-1', roomId: 'room-a', date: '2026-12-02', startHour: 10, durationHours: 1 }),
  ];

  it('returns no conflicts when the room or date is missing', () => {
    expect(getRoomConflicts(events, '', '2026-12-02', 10, 1)).toEqual([]);
    expect(getRoomConflicts(events, 'room-a', '', 10, 1)).toEqual([]);
  });

  it('detects an overlapping booking in the same room and day', () => {
    const conflicts = getRoomConflicts(events, 'room-a', '2026-12-02', 10.5, 1);
    expect(conflicts.map((e) => e.id)).toEqual(['ev-1']);
  });

  it('treats back-to-back bookings as non-conflicting', () => {
    expect(getRoomConflicts(events, 'room-a', '2026-12-02', 11, 1)).toEqual([]);
    expect(getRoomConflicts(events, 'room-a', '2026-12-02', 9, 1)).toEqual([]);
  });

  it('ignores bookings in another room or on another date', () => {
    expect(getRoomConflicts(events, 'room-b', '2026-12-02', 10, 1)).toEqual([]);
    expect(getRoomConflicts(events, 'room-a', '2026-12-03', 10, 1)).toEqual([]);
  });

  it('skips the event being edited when excludeEventId is given', () => {
    expect(getRoomConflicts(events, 'room-a', '2026-12-02', 10, 1, 'ev-1')).toEqual([]);
  });

  it('ignores events that have no room', () => {
    const noRoom = [makeEvent({ id: 'ev-2', roomId: undefined, startHour: 10, durationHours: 1 })];
    expect(getRoomConflicts(noRoom, 'room-a', '2026-12-02', 10, 1)).toEqual([]);
  });
});
