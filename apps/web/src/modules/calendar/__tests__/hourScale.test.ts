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

  test('open hours fill the panel, and keep their normal height when they cannot', () => {
    // 9 open hours and two folds leave less than a quarter pixel of any panel blank.
    for (const panel of [1100, 800, 600]) {
      const used = 9 * fitHourHeight(panel, 9, 2 * FOLD_HEIGHT) + 2 * FOLD_HEIGHT;
      expect(used).toBeLessThanOrEqual(panel);
      expect(panel - used).toBeLessThan(0.25);
    }
    expect(fitHourHeight(400, 9, 2 * FOLD_HEIGHT)).toBe(HOUR_HEIGHT);
    // The least height is 52 px: one pixel short of that, the grid keeps 72 px hours and scrolls.
    expect(fitHourHeight(9 * 52 + 64, 9, 64)).toBe(52);
    expect(fitHourHeight(9 * 52 + 63, 9, 64)).toBe(HOUR_HEIGHT);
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

  const quarters = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => seg(from + i / 4, from + (i + 1) / 4));

  test('keeps a chain that would move a card too far at its own time, in time order', () => {
    const rush = quarters(9, 5);
    expect(stackedBoxes(rush, s)).toEqual(rush.map((one) => scaledBox(one, s)));
    const short = quarters(9, 3);
    const tops = stackedBoxes(short, s).map((box) => box.topPx);
    expect(tops).toEqual([...tops].sort((a, b) => a - b));
    expect(tops[2] - scaledBox(short[2], s).topPx).toBeLessThanOrEqual(24);
  });

  test('never pushes a chain over the late fold or past midnight', () => {
    const late = quarters(17, 4);
    expect(stackedBoxes(late, s)).toEqual(late.map((one) => scaledBox(one, s)));
    const open = buildHourScale(9, 18, { early: true, late: false }, 52);
    const night = quarters(23, 4);
    expect(stackedBoxes(night, open)).toEqual(night.map((one) => scaledBox(one, open)));
  });
});
