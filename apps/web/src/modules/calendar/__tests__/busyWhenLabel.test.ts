// The time line of the busy popover: one day, the next day once, then the end date for anything longer.
import { describe, expect, it } from 'bun:test';
import { busyWhenLabel } from '../BusyPopoverBody';

const block = (date: string, startAt: string, endAt: string) =>
  ({ id: 'b', ownerId: 'u', ownerDisplayName: 'Grace Hopper', showAs: 'busy', date, startHour: 0, durationHours: 0, startAt, endAt });

describe('busyWhenLabel', () => {
  it('keeps one day short and names the next day once', () => {
    expect(busyWhenLabel(block('2026-12-15', '2026-12-15T09:00:00Z', '2026-12-15T09:30:00Z'), 'UTC')).toBe('Tue, Dec 15 · 09:00–09:30');
    expect(busyWhenLabel(block('2026-12-15', '2026-12-15T22:00:00Z', '2026-12-16T02:00:00Z'), 'UTC')).toBe('Tue, Dec 15 · 22:00 – Wed 02:00');
  });

  it('ends at 24:00 when the block stops at midnight', () => {
    expect(busyWhenLabel(block('2026-12-15', '2026-12-15T23:00:00Z', '2026-12-16T00:00:00Z'), 'UTC')).toBe('Tue, Dec 15 · 23:00–24:00');
  });

  it('gives the end date of a block over 3 or 7 days', () => {
    expect(busyWhenLabel(block('2026-12-21', '2026-12-21T14:00:00Z', '2026-12-24T14:00:00Z'), 'UTC')).toBe('Mon, Dec 21 · 14:00 – Thu, Dec 24 14:00');
    expect(busyWhenLabel(block('2026-12-21', '2026-12-21T14:00:00Z', '2026-12-28T14:00:00Z'), 'UTC')).toBe('Mon, Dec 21 · 14:00 – Mon, Dec 28 14:00');
  });
});
