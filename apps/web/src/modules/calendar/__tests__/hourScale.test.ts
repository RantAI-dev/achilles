import { describe, expect, test } from 'bun:test';
import { HOUR_HEIGHT, layoutSegments } from '../calendarSegments';
import { FOLD_HEIGHT, MIN_CARD_PX, buildHourScale, foldCountText, foldLabel, scaledBox, stackedBoxes } from '../hourScale';
import { fitHourHeight } from '../useFitHourHeight';

const seg = (startHour: number, endHour: number) => ({ startHour, endHour, continuesBefore: false, continuesAfter: false });

describe('buildHourScale', () => {
  test('keeps every hour at full height when nothing folds', () => {
    const s = buildHourScale(9, 18, { early: false, late: false });
    expect(s.rows).toHaveLength(24);
    expect(s.totalPx).toBe(24 * HOUR_HEIGHT);
    expect(s.y(9)).toBe(9 * HOUR_HEIGHT);
  });

  test('folds the hours before and after work into one row each', () => {
    const s = buildHourScale(9, 18, { early: true, late: true });
    expect(s.rows.map((r) => (r.kind === 'fold' ? `fold@${r.hour}` : r.hour))).toEqual([
      'fold@0', 9, 10, 11, 12, 13, 14, 15, 16, 17, 'fold@18',
    ]);
    expect(s.totalPx).toBe(2 * FOLD_HEIGHT + 9 * HOUR_HEIGHT);
    expect(s.y(0)).toBe(0);
    expect(s.y(9)).toBe(FOLD_HEIGHT);
    expect(s.y(10.5)).toBe(FOLD_HEIGHT + 1.5 * HOUR_HEIGHT);
    expect(s.y(18)).toBe(FOLD_HEIGHT + 9 * HOUR_HEIGHT);
    expect(s.y(24)).toBe(s.totalPx);
    expect(foldLabel(s.early!)).toBe('00:00–09:00');
  });

  test('folds nothing on a side with no hours, or when work hours are empty', () => {
    expect(buildHourScale(0, 24, { early: true, late: true }).rows).toHaveLength(24);
    expect(buildHourScale(10, 10, { early: true, late: true }).rows).toHaveLength(24);
  });

  test('counts a segment wholly inside a fold, and clips one that crosses into work hours', () => {
    const s = buildHourScale(9, 18, { early: true, late: true });
    expect(s.isFolded(seg(7, 8))).toBe('early');
    expect(s.isFolded(seg(19, 20))).toBe('late');
    // A segment that ends exactly at work start, or starts exactly at work end, is still folded.
    expect(s.isFolded(seg(8, 9))).toBe('early');
    expect(s.isFolded(seg(18, 19))).toBe('late');
    expect(s.isFolded(seg(8.5, 9.25)) === null).toBe(true);
    expect(s.isFolded(seg(17.75, 19)) === null).toBe(true);
    expect(s.isFolded(seg(8, 10)) === null).toBe(true);
    expect(scaledBox(seg(8, 10), s)).toEqual({ topPx: FOLD_HEIGHT + 2, heightPx: HOUR_HEIGHT - 4 });
  });

  test('columns come from the drawn boxes, so two events clipped to one fold edge sit side by side', () => {
    const s = buildHourScale(9, 18, { early: true, late: true });
    // 08:00-09:10 and 09:15-10:00 do not overlap in time, but both are drawn from the fold edge down.
    const items = [{ id: 'a', segment: seg(8, 9 + 1 / 6) }, { id: 'b', segment: seg(9.25, 10) }];
    expect(layoutSegments(items).map((l) => l.columns)).toEqual([1, 1]);
    expect(layoutSegments(items, (x) => scaledBox(x, s)).map((l) => l.column)).toEqual([0, 1]);
  });

  test('the fold pill counts busy blocks apart from events', () => {
    expect(foldCountText(2, 0)).toBe('2 events');
    expect(foldCountText(0, 1)).toBe('1 busy');
    expect(foldCountText(1, 2)).toBe('1 event · 2 busy');
  });

  test('only the open hours get keyboard slots', () => {
    const s = buildHourScale(8, 17, { early: true, late: false });
    expect(s.visibleHours[0]).toBe(8);
    expect(s.visibleHours.at(-1)).toBe(23);
    expect(s.visibleHours).toHaveLength(16);
  });

  test('a half-hour work edge folds only the whole hours before it', () => {
    const s = buildHourScale(8.5, 17.5, { early: true, late: true });
    expect(s.early).toEqual({ edge: 'early', from: 0, to: 8 });
    expect(s.late).toEqual({ edge: 'late', from: 18, to: 24 });
    expect(s.visibleHours).toEqual([8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(s.y(8.5)).toBe(FOLD_HEIGHT + HOUR_HEIGHT / 2);
  });

  test('open hours grow to fill a tall panel, never below the normal height', () => {
    // 9 open hours and two folds in a 1100px panel: (1100 - 64) / 9 = 115.
    expect(fitHourHeight(1100, 9, 2 * FOLD_HEIGHT)).toBe(115);
    expect(fitHourHeight(600, 9, 2 * FOLD_HEIGHT)).toBe(HOUR_HEIGHT);
    expect(fitHourHeight(0, 9, 0)).toBe(HOUR_HEIGHT);
    const s = buildHourScale(9, 18, { early: true, late: true }, 115);
    expect(s.totalPx).toBe(2 * FOLD_HEIGHT + 9 * 115);
    expect(s.y(10)).toBe(FOLD_HEIGHT + 115);
  });
});

describe('stackedBoxes', () => {
  const s = buildHourScale(9, 18, { early: true, late: true }, 52);

  test('moves a card under a short one that ended before it, and keeps its end', () => {
    const [short, next] = stackedBoxes([seg(9, 9.25), seg(9.25, 10)], s);
    expect(short.heightPx).toBe(MIN_CARD_PX);
    expect(next.topPx).toBe(short.topPx + MIN_CARD_PX + 1);
    expect(next.topPx + next.heightPx).toBe(s.y(10) - 2);
  });

  test('leaves events that overlap in time in place, so they share the day in columns', () => {
    const both = [seg(9, 10), seg(9.5, 10.5)];
    expect(stackedBoxes(both, s)).toEqual(both.map((one) => scaledBox(one, s)));
  });

  test('stops moving cards before they sit at the wrong time', () => {
    const rush = [0, 1, 2, 3, 4, 5].map((i) => seg(9 + i / 12, 9 + (i + 1) / 12));
    stackedBoxes(rush, s).forEach((box, i) => {
      expect(box.topPx - scaledBox(rush[i], s).topPx).toBeLessThanOrEqual(24);
    });
  });
});
