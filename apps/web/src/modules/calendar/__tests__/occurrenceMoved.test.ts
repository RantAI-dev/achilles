import { describe, expect, it } from 'bun:test';
import { isMovedOccurrence, type OccurrenceStartRef } from '../recurrenceScope';

function timed(startAt: string, recurrenceInstanceStart: string | null): OccurrenceStartRef {
  return {
    isAllDay: false,
    startAt,
    startOn: null,
    date: startAt.slice(0, 10),
    recurrenceInstanceStart,
  };
}

function allDay(startOn: string | null, date: string, recurrenceInstanceStart: string | null): OccurrenceStartRef {
  return {
    isAllDay: true,
    startAt: `${startOn ?? date}T00:00:00.000Z`,
    startOn,
    date,
    recurrenceInstanceStart,
  };
}

describe('isMovedOccurrence', () => {
  it('is false for a timed occurrence that only carries its own row (cancelled or renamed)', () => {
    expect(isMovedOccurrence(timed('2026-12-14T02:30:00.000Z', '2026-12-14T02:30:00.000Z'))).toBe(false);
  });

  it('compares instants, not strings, so the same instant in another offset is not moved', () => {
    expect(isMovedOccurrence(timed('2026-12-14T09:30:00+07:00', '2026-12-14T02:30:00.000Z'))).toBe(false);
  });

  it('is true when a timed occurrence starts at a different time than its instance start', () => {
    expect(isMovedOccurrence(timed('2026-12-14T03:30:00.000Z', '2026-12-14T02:30:00.000Z'))).toBe(true);
    expect(isMovedOccurrence(timed('2026-12-15T02:30:00.000Z', '2026-12-14T02:30:00.000Z'))).toBe(true);
  });

  it('is false when a timed row names no instance start', () => {
    expect(isMovedOccurrence(timed('2026-12-14T02:30:00.000Z', null))).toBe(false);
  });

  it('is false for an all-day occurrence still on its instance date', () => {
    expect(isMovedOccurrence(allDay('2026-12-14', '2026-12-14', '2026-12-14T00:00:00.000Z'))).toBe(false);
    expect(isMovedOccurrence(allDay(null, '2026-12-14', '2026-12-14T00:00:00.000Z'))).toBe(false);
  });

  it('is true when an all-day occurrence starts on a different date than its instance start', () => {
    expect(isMovedOccurrence(allDay('2026-12-15', '2026-12-15', '2026-12-14T00:00:00.000Z'))).toBe(true);
  });

  it('is false when an all-day row names no instance start', () => {
    expect(isMovedOccurrence(allDay('2026-12-14', '2026-12-14', null))).toBe(false);
  });
});
