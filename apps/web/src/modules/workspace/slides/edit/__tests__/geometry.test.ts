import { describe, expect, it } from 'bun:test';
import { bounds, corners, pagePoint, toFrame, turned, union, type Point } from '../geometry';

const near = (points: readonly Point[]) => points.map(([x, y]) => [Math.round(x) || 0, Math.round(y) || 0]);

describe('geometry', () => {
  it('finds the page point under a pointer for where the stage stands and its scale', () => {
    expect(pagePoint([150, 100], { left: 100, top: 50 }, 0.5)).toEqual([952_500, 952_500]);
    expect(pagePoint([100, 50], { left: 100, top: 50 }, 2)).toEqual([0, 0]);
  });

  it('turns a point clockwise about a middle', () => {
    expect(near([turned([10, 0], [0, 0], 90 * 60_000)])).toEqual([[0, 10]]);
    expect(near([turned([30, 20], [20, 20], 180 * 60_000)])).toEqual([[10, 20]]);
    expect(turned([3, 4], [1, 1], 0)).toEqual([3, 4]);
  });

  it('gives a point as it lies inside a turned frame', () => {
    // The frame is 100 by 40 about (50, 20); turned a quarter, its top left corner stands top right.
    expect(near([toFrame([70, -30], [0, 0, 100, 40], 90 * 60_000)])).toEqual([[0, 0]]);
    expect(toFrame([15, 27], [10, 20, 100, 40], 0)).toEqual([5, 7]);
  });

  it('gives the corners and the bounds of a turned frame', () => {
    expect(near(corners([0, 0, 100, 40], 90 * 60_000))).toEqual([[70, -30], [70, 70], [30, 70], [30, -30]]);
    expect(bounds([0, 0, 100, 40], 90 * 60_000).map(Math.round)).toEqual([30, -30, 40, 100]);
    expect(bounds([5, 6, 7, 8], 0)).toEqual([5, 6, 7, 8]);
  });

  it('unites frames', () => {
    expect(union([[10, 10, 10, 10], [50, 0, 10, 5]])).toEqual([10, 0, 50, 20]);
    expect(union([])).toEqual([0, 0, 0, 0]);
  });
});
