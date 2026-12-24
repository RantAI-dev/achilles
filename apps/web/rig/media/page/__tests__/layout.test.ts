import { describe, expect, test } from 'bun:test';
import { hueOf } from '../colors';
import { layTiles } from '../tiles';

describe('places for the videos', () => {
  const window = { width: 1280, height: 913 };
  test('leave 640x360 to each of up to four, all in the window and apart', () => {
    for (const count of [1, 2, 4, 9]) {
      const places = layTiles(count, window);
      expect(places).toHaveLength(count);
      for (const [i, a] of places.entries()) {
        if (count <= 4) expect([a.width, a.height]).toEqual([640, 360]);
        expect(a.left + a.width).toBeLessThanOrEqual(window.width);
        expect(a.top + a.height).toBeLessThanOrEqual(window.height);
        for (const b of places.slice(i + 1)) {
          expect(a.left + a.width <= b.left || b.left + b.width <= a.left || a.top + a.height <= b.top).toBe(true);
        }
      }
    }
  });

  test('shrink with their shape when more have to fit', () => {
    const [first] = layTiles(9, window);
    expect(first!.width).toBe(426);
    expect(Math.abs(first!.width / first!.height - 16 / 9)).toBeLessThan(0.02);
  });
});

describe('colours of a normal person', () => {
  /** Red, green and blue of `hsl(hue 80% 60%)`, 0 to 1. */
  const rgb = (hue: number) =>
    [0, 8, 4].map((n) => {
      const k = (n + hue / 30) % 12;
      return 0.6 - 0.32 * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    });
  const magenta = ([r, g, b]: number[]) => Math.min(r!, b!) - g!;

  test('never come near the magenta of the marker case, not even where two of them blend', () => {
    const hues = Array.from({ length: 400 }, (_, i) => hueOf(i));
    expect(hues.some((hue) => hue >= 280 && hue <= 340)).toBe(false);
    const colors = [...new Set(hues)].filter((hue) => hue % 5 === 0).map(rgb);
    let nearest = -1;
    for (const a of colors) for (const b of colors) nearest = Math.max(nearest, magenta(a.map((v, i) => (v + b[i]!) / 2)));
    expect(magenta(rgb(300))).toBeGreaterThan(0.6);
    expect(nearest).toBeLessThan(0.1);
  });
});
