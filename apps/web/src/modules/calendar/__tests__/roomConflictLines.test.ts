import { describe, expect, it } from 'bun:test';
import type { RoomConflictResponse } from '../../../api/clients/calendar';
import {
  formatRoomConflictLine,
  isConflictedOccurrence,
  roomConflictSummary,
} from '../roomConflictLines';

const CONFLICT: RoomConflictResponse = {
  startAt: '2026-12-16T10:00:00.000Z',
  endAt: '2026-12-16T11:00:00.000Z',
  bookedById: 'user-grace',
  bookedByDisplayName: 'Grace Hopper',
};

describe('formatRoomConflictLine', () => {
  it('names the day, the range and who booked it', () => {
    expect(formatRoomConflictLine(CONFLICT, 'UTC')).toBe(
      'Wed, Dec 16 · 10:00–11:00 · Booked by Grace Hopper'
    );
  });

  it('formats the instants in the given time zone', () => {
    expect(formatRoomConflictLine(CONFLICT, 'America/New_York')).toBe(
      'Wed, Dec 16 · 05:00–06:00 · Booked by Grace Hopper'
    );
  });
});

describe('roomConflictSummary', () => {
  it('prefixes the line with "Room conflicts:" for one conflict', () => {
    expect(roomConflictSummary([CONFLICT], 'UTC')).toBe(
      'Room conflicts: Wed, Dec 16 · 10:00–11:00 · Booked by Grace Hopper'
    );
  });

  it('shows three conflicts and how many more remain', () => {
    const conflicts = [0, 1, 2, 3, 4].map((n) => ({
      ...CONFLICT,
      startAt: `2026-12-1${6 + n}T10:00:00.000Z`,
      endAt: `2026-12-1${6 + n}T11:00:00.000Z`,
    }));
    const summary = roomConflictSummary(conflicts, 'UTC');
    expect(summary).toContain('Room conflicts: ');
    expect(summary).toContain('and 2 more');
    expect(summary.match(/Booked by Grace Hopper/g)).toHaveLength(3);
  });
});

describe('isConflictedOccurrence', () => {
  it('marks the occurrence the booking overlaps', () => {
    expect(
      isConflictedOccurrence({ startAt: CONFLICT.startAt, endAt: CONFLICT.endAt }, [CONFLICT])
    ).toBe(true);
  });

  it('marks an occurrence that contains the booking start', () => {
    expect(
      isConflictedOccurrence(
        { startAt: '2026-12-16T10:00:00.000Z', endAt: '2026-12-16T12:00:00.000Z' },
        [{ ...CONFLICT, startAt: '2026-12-16T11:00:00.000Z', endAt: '2026-12-16T12:00:00.000Z' }]
      )
    ).toBe(true);
  });

  it('leaves a neighbouring occurrence alone', () => {
    expect(
      isConflictedOccurrence(
        { startAt: '2026-12-17T10:00:00.000Z', endAt: '2026-12-17T11:00:00.000Z' },
        [CONFLICT]
      )
    ).toBe(false);
  });

  it('leaves an all-day occurrence alone', () => {
    expect(isConflictedOccurrence({ startOn: '2026-12-16', endOn: '2026-12-16' }, [CONFLICT])).toBe(
      false
    );
  });
});
