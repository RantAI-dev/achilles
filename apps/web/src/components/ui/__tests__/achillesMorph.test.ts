import { describe, expect, it } from 'bun:test';
import { forward, shapeValues } from '../achillesMorph';
import { EYE_POINTS, RING_POINTS, SHAPES, resample } from '../achillesShapes';

describe('Achilles shapes', () => {
  it('give every mood the same strokes, so any one can become any other', () => {
    const length = shapeValues(SHAPES.idle).length;
    for (const shape of Object.values(SHAPES)) {
      expect(shape.ring.length).toBe(RING_POINTS);
      expect(shape.eyes.map((eye) => eye.points.length)).toEqual([EYE_POINTS, EYE_POINTS]);
      const values = shapeValues(shape);
      expect(values.length).toBe(length);
      expect(values.every(Number.isFinite)).toBe(true);
    }
  });

  it('keep the eyes clear of the ring', () => {
    for (const { ring, eyes } of Object.values(SHAPES)) {
      for (const eye of eyes) {
        const gap = Math.min(...eye.points.flatMap(([x, y]) => ring.map(([a, b]) => Math.hypot(a - x, b - y))));
        expect(gap).toBeGreaterThan(5 + eye.width / 2);
      }
    }
  });

  it('spreads points evenly along a path', () => {
    expect(resample([[0, 0], [1, 0], [10, 0]], 3)).toEqual([[0, 0], [5, 0], [10, 0]]);
  });

  it('only ever unwinds a turn forwards', () => {
    expect([200, -90, 450, 725, -725].map(forward)).toEqual([-160, -90, -270, -355, -5]);
    expect(Math.abs(forward(360))).toBe(0);
  });
});
