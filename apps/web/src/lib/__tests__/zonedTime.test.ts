// The server's wall-clock rules (docs/calendar-meetings.md "Calendar"), the same cases the calendar
// events contract checks, so the demo transport and the views resolve times as the server does.
import { describe, expect, it } from 'bun:test';
import { instantToWallClock, parseWallClock, startOfDayInstant, wallClockToInstant } from '../zonedTime';

const iso = (local: string, zone: string) => wallClockToInstant(local, zone)?.toISOString() ?? null;

describe('wallClockToInstant', () => {
  it('resolves a plain wall clock in a fixed zone', () => {
    expect(iso('2026-12-14T10:00:00', 'Asia/Jakarta')).toBe('2026-12-14T03:00:00.000Z');
    expect(iso('2026-12-14T10:00', 'UTC')).toBe('2026-12-14T10:00:00.000Z');
  });

  it('shifts a DST gap forward', () => {
    expect(iso('2026-03-08T02:30:00', 'America/New_York')).toBe('2026-03-08T07:30:00.000Z');
  });

  it('takes the earlier instant in a DST overlap', () => {
    expect(iso('2026-11-01T01:30:00', 'America/New_York')).toBe('2026-11-01T05:30:00.000Z');
  });

  it('rejects malformed clocks and unknown zones', () => {
    expect(iso('2026-02-30T10:00:00', 'UTC')).toBeNull();
    expect(iso('2026-12-14 10:00', 'UTC')).toBeNull();
    expect(iso('2026-12-14T24:00:00', 'UTC')).toBeNull();
    expect(iso('2026-12-14T10:00:00', 'Mars/Olympus')).toBeNull();
    expect(parseWallClock('2026-12-14T10:00:61')).toBeNull();
  });
});

describe('instantToWallClock', () => {
  it('reads an instant back in the zone', () => {
    expect(instantToWallClock('2026-12-14T03:00:00.000Z', 'Asia/Jakarta')).toBe('2026-12-14T10:00:00');
    expect(instantToWallClock('2026-11-01T06:30:00.000Z', 'America/New_York')).toBe('2026-11-01T01:30:00');
  });

  it('round-trips midnight of a date', () => {
    expect(startOfDayInstant('2026-12-25', 'Asia/Jakarta')?.toISOString()).toBe('2026-12-24T17:00:00.000Z');
  });
});
