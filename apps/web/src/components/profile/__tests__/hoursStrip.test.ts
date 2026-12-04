import { describe, expect, it } from 'bun:test';
import { hoursStripGeometry } from '../hoursStrip';

const HOURS = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };

describe('hoursStripGeometry', () => {
  it('is null when the local time is unknown, so no strip is drawn', () => {
    expect(hoursStripGeometry(HOURS, null)).toBeNull();
  });

  it('places the band from start to end on a working day', () => {
    const geometry = hoursStripGeometry(HOURS, { time: '12:00', weekday: 3, minutes: 720 });
    expect(geometry?.band?.left).toBeCloseTo(37.5);
    expect(geometry?.band?.width).toBeCloseTo(37.5);
    expect(geometry?.markerLeft).toBeCloseTo(50);
  });

  it('shows no band on a day off but keeps the marker', () => {
    const geometry = hoursStripGeometry(HOURS, { time: '12:00', weekday: 6, minutes: 720 });
    expect(geometry?.band).toBeNull();
    expect(geometry?.markerLeft).toBeCloseTo(50);
  });

  it('shows no band without working hours', () => {
    const geometry = hoursStripGeometry(null, { time: '00:00', weekday: 1, minutes: 0 });
    expect(geometry).toEqual({ band: null, markerLeft: 0 });
  });

  it('ends the band at 24:00 without overflowing the track', () => {
    const late = { days: [1], start: '20:00', end: '24:00' };
    const geometry = hoursStripGeometry(late, { time: '23:59', weekday: 1, minutes: 1439 });
    expect(geometry?.band?.left).toBeCloseTo(83.333, 2);
    expect((geometry?.band?.left ?? 0) + (geometry?.band?.width ?? 0)).toBeCloseTo(100);
    expect(geometry?.markerLeft).toBeCloseTo(99.93, 2);
  });
});
