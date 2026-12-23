import { describe, expect, it } from 'bun:test';
import type { Frame } from '../../deck';
import { guides } from '../guides';

const page = [10_000, 6_000] as const;
const none: Frame[] = [];
const snap = (moving: Frame, others: readonly Frame[] = none) => guides(moving, others, page, 5);
const gaps = (moving: Frame, others: readonly Frame[]) =>
  snap(moving, others)
    .lines.filter((line) => line.gap)
    .map((line) => (line.axis === 'x' ? [line.x1, line.x2] : [line.y1, line.y2]))
    .sort((a, b) => a[0] - b[0]);

describe('guides of the page', () => {
  it('holds edges and middles, with a line across the page', () => {
    expect(snap([3, 100, 100, 50])).toEqual({ dx: -3, dy: 0, lines: [{ axis: 'x', x1: 0, y1: 0, x2: 0, y2: 6_000, gap: false }] });
    expect(snap([4_953, 100, 100, 50]).dx).toBe(-3);
    expect(snap([9_896, 5_952, 100, 50])).toMatchObject({ dx: 4, dy: -2 });
    expect(snap([100, 2_972, 100, 50]).dy).toBe(3);
  });

  it('says nothing beyond the tolerance', () => {
    expect(snap([6, 100, 100, 50])).toEqual({ dx: 0, dy: 0, lines: [] });
  });
});

describe('guides of the other boxes', () => {
  it('holds edges and middles to theirs, the line reaching from one box to the other', () => {
    expect(snap([1_998, 100, 40, 40], [[2_000, 3_000, 100, 50]])).toEqual({
      dx: 2,
      dy: 0,
      lines: [{ axis: 'x', x1: 2_000, y1: 100, x2: 2_000, y2: 3_050, gap: false }],
    });
    expect(snap([1_962, 100, 40, 40], [[2_000, 3_000, 100, 50]]).dx).toBe(-2);
    expect(snap([2_028, 100, 40, 40], [[2_000, 3_000, 100, 50]]).dx).toBe(2);
  });

  it('takes the nearest on each axis', () => {
    const others: Frame[] = [[2_000, 3_000, 700, 50], [2_006, 4_000, 700, 50]];
    expect(snap([2_004, 3_996, 40, 40], others)).toMatchObject({ dx: 2, dy: 4 });
  });
});

describe('equal gaps', () => {
  const row: Frame[] = [[1_000, 1_000, 100, 100], [1_150, 1_000, 100, 100]];

  it('continues the row on either side by the gap of its neighbours', () => {
    expect(snap([1_303, 1_020, 80, 30], row).dx).toBe(-3);
    expect(gaps([1_303, 1_020, 80, 30], row)).toEqual([[1_100, 1_150], [1_250, 1_300]]);
    expect(snap([872, 1_020, 80, 30], row).dx).toBe(-2);
    expect(gaps([872, 1_020, 80, 30], row)).toEqual([[950, 1_000], [1_100, 1_150]]);
  });

  it('puts a box in the middle between two, when it fits there', () => {
    const apart: Frame[] = [[1_000, 1_000, 100, 100], [1_500, 1_000, 100, 100]];
    expect(snap([1_254, 1_020, 100, 30], apart).dx).toBe(-4);
    expect(gaps([1_254, 1_020, 100, 30], apart)).toEqual([[1_100, 1_250], [1_350, 1_500]]);
  });

  it('does so down the page too', () => {
    const column: Frame[] = [[1_000, 1_000, 100, 100], [1_000, 1_150, 100, 100]];
    expect(snap([1_020, 1_303, 30, 80], column).dy).toBe(-3);
    expect(gaps([1_020, 1_303, 30, 80], column)).toEqual([[1_100, 1_150], [1_250, 1_300]]);
  });

  it('leaves a box outside the row alone', () => {
    expect(snap([1_303, 3_000, 80, 30], row).dx).toBe(0);
  });
});

it('reads the other boxes once for a drag', () => {
  let reads = 0;
  const others = Array.from(
    { length: 500 },
    (_, i) => new Proxy([i * 17, i * 11, 30, 30] as Frame, { get: (frame, key) => ((reads += 1), Reflect.get(frame, key)) }),
  );
  snap([100, 100, 30, 30], others);
  expect(reads > 0).toBe(true);
  reads = 0;
  snap([200, 300, 30, 30], others);
  snap([400, 500, 30, 30], others);
  // The page may come as a new object on each event of the drag.
  guides([300, 400, 30, 30], others, [...page], 5);
  expect(reads).toBe(0);
  guides([300, 400, 30, 30], others, [page[0], page[1] + 1], 5);
  expect(reads > 0).toBe(true);
});
