import { describe, expect, test } from 'bun:test';
import { buildHourScale } from '../hourScale';
import { rangeFrom } from '../useRangeDrag';

describe('rangeFrom', () => {
  test('runs from the pressed quarter to the nearest quarter under the pointer', () => {
    expect(rangeFrom(11, 13.4)).toEqual({ startHour: 11, endHour: 13.5 });
    // Upward, the pressed quarter stays inside the range.
    expect(rangeFrom(15.5, 14.6)).toEqual({ startHour: 14.5, endHour: 15.75 });
  });

  test('is never shorter than a quarter and never runs past the last open hour', () => {
    expect(rangeFrom(10, 10.05)).toEqual({ startHour: 10, endHour: 10.25 });
    expect(rangeFrom(17, 19, 18)).toEqual({ startHour: 17, endHour: 18 });
  });
});

describe('hourAt', () => {
  test('reads the hour back from a pixel offset, held inside the open hours', () => {
    const open = buildHourScale(9, 18, { early: false, late: false }, 60);
    expect(open.hourAt(open.y(13.25))).toBe(13.25);
    const folded = buildHourScale(9, 18, { early: true, late: true }, 60);
    expect(folded.hourAt(folded.y(10.5))).toBe(10.5);
    expect(folded.hourAt(0)).toBe(9);
    expect(folded.hourAt(10_000)).toBe(18);
  });
});
