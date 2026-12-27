import { describe, expect, test } from 'bun:test';
import { contrastOf, PATCH, READ } from '../patch';
import { screenPage } from '../screenPage';

const rows = (width: number, height: number, at: (x: number) => number) =>
  Array.from({ length: width * height }, (_, i) => at(i % width));

describe('the contrast of the patch', () => {
  test('is full for stripes of 2 px, wherever they begin, and half as much for half the range', () => {
    for (const shift of [0, 1, 2, 3]) {
      expect(contrastOf(rows(40, 4, (x) => ((x + shift) % 4 < 2 ? 0 : 255)), 40, 4)).toBe(1);
    }
    expect(contrastOf(rows(40, 4, (x) => (x % 4 < 2 ? 64 : 191.5)), 40, 4)).toBeCloseTo(0.5, 5);
  });

  test('is nothing for flat grey, for stripes too fine to be these, and for no picture at all', () => {
    expect(contrastOf(rows(40, 4, () => 128), 40, 4)).toBe(0);
    expect(contrastOf(rows(40, 4, (x) => (x % 2) * 255), 40, 4)).toBe(0);
    expect(contrastOf([], 0, 0)).toBe(0);
  });

  test('is read inside the patch, which lies below the strip', () => {
    expect(PATCH.top).toBeGreaterThan((2 * 16) / 180);
    expect(READ.left).toBeGreaterThan(PATCH.left);
    expect(READ.top).toBeGreaterThan(PATCH.top);
    expect(READ.left + READ.width).toBeLessThan(PATCH.left + PATCH.width);
    expect(READ.top + READ.height).toBeLessThan(PATCH.top + PATCH.height);
  });
});

test('the page of text is painted once for 5 s and then another one', () => {
  let texts: string[] = [];
  let boxes = 0;
  const pen = { fillRect: () => void boxes++, fillText: (text: string) => void texts.push(text) };
  const paint = screenPage(pen as unknown as CanvasRenderingContext2D, 1920, 1080);
  const painted = (now: number) => {
    [texts, boxes] = [[], 0];
    paint(now);
    return { texts, boxes };
  };
  const first = painted(10_000);
  expect(first.texts.length).toBeGreaterThan(20);
  expect(painted(14_999)).toEqual({ texts: [], boxes: 0 });
  const second = painted(15_000);
  expect(second.texts).toHaveLength(first.texts.length);
  expect(second.texts[0] === first.texts[0]).toBe(false);
});
