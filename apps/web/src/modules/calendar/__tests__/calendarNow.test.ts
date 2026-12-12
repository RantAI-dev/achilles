import { describe, expect, it } from 'bun:test';
import { calendarNowInZone } from '../calendarNow';

describe('calendarNowInZone', () => {
  it('reads the hour of the calendar zone, not the computer zone', () => {
    expect(calendarNowInZone(Date.UTC(2026, 5, 15, 17, 30), 'UTC')).toEqual({
      dateIso: '2026-06-15',
      hourFloat: 17.5,
    });
  });

  it('rolls today over at the zone midnight, so the two zones can disagree on the day', () => {
    expect(calendarNowInZone(Date.UTC(2026, 5, 15, 17, 30), 'Asia/Jakarta')).toEqual({
      dateIso: '2026-06-16',
      hourFloat: 0.5,
    });
  });

  it('keeps a half-hour zone offset in the hour', () => {
    expect(calendarNowInZone(Date.UTC(2026, 5, 15, 17, 0), 'Asia/Kolkata')).toEqual({
      dateIso: '2026-06-15',
      hourFloat: 22.5,
    });
  });

  it('flips the date between the last second and the first second of the zone day', () => {
    const beforeMidnight = calendarNowInZone(Date.UTC(2026, 5, 15, 16, 59, 59), 'Asia/Jakarta');
    expect(beforeMidnight.dateIso).toBe('2026-06-15');
    expect(beforeMidnight.hourFloat).toBeCloseTo(23 + 59 / 60 + 59 / 3600, 6);
    expect(calendarNowInZone(Date.UTC(2026, 5, 15, 17, 0, 0), 'Asia/Jakarta')).toEqual({
      dateIso: '2026-06-16',
      hourFloat: 0,
    });
  });

  it('rolls a half-hour zone over at its own midnight, not on the hour', () => {
    expect(calendarNowInZone(Date.UTC(2026, 5, 15, 18, 29, 59), 'Asia/Kolkata').dateIso).toBe(
      '2026-06-15'
    );
    expect(calendarNowInZone(Date.UTC(2026, 5, 15, 18, 30, 0), 'Asia/Kolkata')).toEqual({
      dateIso: '2026-06-16',
      hourFloat: 0,
    });
  });

  it('follows daylight saving in the zone instead of a fixed offset', () => {
    expect(calendarNowInZone(Date.UTC(2026, 0, 15, 15, 0), 'America/New_York')).toEqual({
      dateIso: '2026-01-15',
      hourFloat: 10,
    });
    expect(calendarNowInZone(Date.UTC(2026, 6, 15, 15, 0), 'America/New_York')).toEqual({
      dateIso: '2026-07-15',
      hourFloat: 11,
    });
  });
});
