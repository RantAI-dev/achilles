// `dayWindow` is the one-civil-day window Home queries the calendar with: it starts at the zone's
// midnight and spans exactly that civil day — 23 or 25 hours across daylight saving, not a fixed
// 24-hour slice.
import { describe, expect, it } from 'bun:test';
import { dayWindow } from '../useHomeSchedule';

function hours(w: { fromAt: string; toAt: string }): number {
  return (Date.parse(w.toAt) - Date.parse(w.fromAt)) / 3_600_000;
}

describe('dayWindow across DST and zone midnight', () => {
  it('spans 23 h on the New York spring-forward day', () => {
    expect(hours(dayWindow('2026-03-08', 'America/New_York'))).toBe(23);
  });

  it('spans 25 h on the New York fall-back day', () => {
    expect(hours(dayWindow('2026-11-01', 'America/New_York'))).toBe(25);
  });

  it('spans 24 h in Jakarta and starts at its zone midnight', () => {
    const w = dayWindow('2026-12-12', 'Asia/Jakarta');
    expect(w.fromAt).toBe('2026-12-11T17:00:00.000Z');
    expect(hours(w)).toBe(24);
  });

  it('starts at the Los Angeles midnight, eight hours after UTC midnight', () => {
    expect(dayWindow('2026-12-11', 'America/Los_Angeles').fromAt).toBe('2026-12-11T08:00:00.000Z');
  });
});
