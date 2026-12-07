import { describe, expect, test } from 'bun:test';
import {
  addDaysToDate,
  intervalsOverlap,
  parseEventWallClock,
  parseRfc3339Instant,
  parseStrictDate,
  projectAllDayRange,
  resolveTimedSlot,
} from '../calendarTime';
import orgFixture from '../fixtures/org.json';
import { DemoStore } from '../store';

describe('calendarTime helpers', () => {
  test('parseStrictDate validates real calendar dates and year bounds', () => {
    expect(parseStrictDate('2026-12-14')).toEqual({ year: 2026, month: 12, day: 14, dayIndex: 20801 });
    expect(parseStrictDate('2024-02-29')).not.toBeNull();
    expect(parseStrictDate('2027-02-29')).toBeNull();
    expect(parseStrictDate('2027-02-30')).toBeNull();
    expect(parseStrictDate('0000-01-01')).toBeNull();
    expect(parseStrictDate('1999-12-31', { minYear: 2000, maxYear: 2099 })).toBeNull();
    expect(addDaysToDate('2026-12-31', 1)).toBe('2027-01-01');
  });

  test('parseEventWallClock and parseRfc3339Instant validate formats', () => {
    expect(parseEventWallClock('2026-12-14T09:30:00')).toBe('2026-12-14T09:30:00');
    expect(parseEventWallClock('1999-12-31T09:30:00')).toBeNull();
    expect(parseEventWallClock('2026-12-14 09:30:00')).toBeNull();
    expect(parseRfc3339Instant('2026-12-14T09:30:00.000Z')).toBe(Date.UTC(2026, 11, 14, 9, 30, 0, 0));
    expect(parseRfc3339Instant('2026-12-14T09:30:00+07:00')).toBe(Date.UTC(2026, 11, 14, 2, 30, 0, 0));
    expect(parseRfc3339Instant('2026-12-14')).toBeNull();
  });

  test('resolveTimedSlot handles DST gap (shift forward) and overlap (earlier instant)', () => {
    const gap = resolveTimedSlot('2026-03-08T02:30:00', 'America/New_York', 60);
    expect(gap).toEqual({
      startAt: '2026-03-08T07:30:00.000Z',
      endAt: '2026-03-08T08:30:00.000Z',
      startAtMs: Date.UTC(2026, 2, 8, 7, 30, 0),
      endAtMs: Date.UTC(2026, 2, 8, 8, 30, 0),
    });

    const overlap = resolveTimedSlot('2026-11-01T01:30:00', 'America/New_York', 60);
    expect(overlap).toEqual({
      startAt: '2026-11-01T05:30:00.000Z',
      endAt: '2026-11-01T06:30:00.000Z',
      startAtMs: Date.UTC(2026, 10, 1, 5, 30, 0),
      endAtMs: Date.UTC(2026, 10, 1, 6, 30, 0),
    });
  });

  test('projectAllDayRange projects inclusive dates to midnight-to-midnight in the zone', () => {
    const jakarta = projectAllDayRange('2026-12-24', '2026-12-24', 'Asia/Jakarta');
    expect(jakarta).toEqual({
      startAt: '2026-12-23T17:00:00.000Z',
      endAt: '2026-12-24T17:00:00.000Z',
      startAtMs: Date.UTC(2026, 11, 23, 17, 0, 0),
      endAtMs: Date.UTC(2026, 11, 24, 17, 0, 0),
    });
  });

  test('intervalsOverlap treats half-open touching slots as non-overlapping', () => {
    expect(intervalsOverlap(100, 200, 200, 300)).toBe(false);
    expect(intervalsOverlap(200, 300, 100, 200)).toBe(false);
    expect(intervalsOverlap(100, 200, 199, 300)).toBe(true);
    expect(intervalsOverlap(100, 200, 120, 150)).toBe(true);
  });
});

describe('CalendarStore seeding and room overlap', () => {
  test('seeds fixture org, defaults non-fixture orgs, and restores on reset()', () => {
    const store = new DemoStore();
    expect(store.calendar.getSettings(orgFixture.id).defaultTimeZone).toBe('Asia/Jakarta');
    expect(store.calendar.getSettings('other-org')).toEqual({
      workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' },
      weekStartsOn: 'monday',
      defaultTimeZone: 'Asia/Jakarta',
      updatedAt: null,
    });
    expect(store.calendar.holidays.size).toBeGreaterThan(0);
    expect(store.calendar.rooms.size).toBeGreaterThan(0);
    expect(store.calendar.events.size).toBeGreaterThan(0);

    const seededRooms = store.calendar.rooms.size;
    store.calendar.rooms.clear();
    expect(store.calendar.rooms.size).toBe(0);
    store.reset();
    expect(store.calendar.rooms.size).toBe(seededRooms);
  });

  test('findRoomConflicts detects overlap, allows touching slots, and honours excludeEventId', () => {
    const store = new DemoStore();
    // Fixture event fae482c0-88e3-5705-ad40-20512fea3bc8 books Room A on 2026-12-14T10:00:00 Asia/Jakarta (03:00Z..04:00Z)
    const roomA = 'd8dea1f5-83c9-5ba0-879c-a4dbc7cf84d4';
    const eventId = 'fae482c0-88e3-5705-ad40-20512fea3bc8';
    const start = Date.UTC(2026, 11, 14, 3, 30, 0);
    const end = Date.UTC(2026, 11, 14, 4, 30, 0);

    expect(store.calendar.findRoomConflicts(orgFixture.id, roomA, start, end)).toHaveLength(1);
    expect(store.calendar.findRoomConflicts(orgFixture.id, roomA, start, end, eventId)).toHaveLength(0);

    // Touching after: 04:00Z..05:00Z
    expect(
      store.calendar.findRoomConflicts(
        orgFixture.id,
        roomA,
        Date.UTC(2026, 11, 14, 4, 0, 0),
        Date.UTC(2026, 11, 14, 5, 0, 0)
      )
    ).toHaveLength(0);
  });
});
