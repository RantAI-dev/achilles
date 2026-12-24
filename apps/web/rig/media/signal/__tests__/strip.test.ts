import { describe, expect, test } from 'bun:test';
import { encodeStrip, readStrip, STAMP_PERIOD, stripRects, unwrapStamp } from '../strip';
import { seeded } from './random';

function draw(cells: ArrayLike<number>, width: number, height: number): Float64Array {
  const luma = new Float64Array(width * height).fill(128);
  for (const rect of stripRects(cells, width, height)) {
    for (let y = rect.y; y < rect.y + rect.height; y++) {
      luma.fill(rect.color === '#ffffff' ? 255 : 0, y * width + rect.x, y * width + rect.x + rect.width);
    }
  }
  return luma;
}

/** Half size by box average, a 3x3 blur, contrast squeezed to 16..235 and noise of 8% of the range. */
function damage(source: Float64Array, width: number, height: number, random: () => number): Uint8Array {
  const w = width / 2;
  const h = height / 2;
  const small = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const at = 2 * y * width + 2 * x;
      small[y * w + x] = (source[at]! + source[at + 1]! + source[at + width]! + source[at + width + 1]!) / 4;
    }
  }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const yy = Math.min(h - 1, Math.max(0, y + dy));
          sum += small[yy * w + Math.min(w - 1, Math.max(0, x + dx))]!;
        }
      }
      const squeezed = 16 + (sum / 9) * (219 / 255);
      out[y * w + x] = Math.min(255, Math.max(0, Math.round(squeezed + (random() * 2 - 1) * 0.08 * 255)));
    }
  }
  return out;
}

describe('strip', () => {
  test('lays out references, time, person, check sum and a spare cell', () => {
    const cells = encodeStrip(2 ** 23 + 1, 1);
    expect(cells).toHaveLength(40);
    expect([cells[0], cells[1], cells[39]]).toEqual([1, 0, 0]);
    expect([...cells.slice(2, 26)].join('')).toBe(`1${'0'.repeat(22)}1`);
    expect([...cells.slice(26, 31)].join('')).toBe('00001');
  });

  test('covers the width with rows of 16 pixels at 180 high and scales', () => {
    const rects = stripRects(encodeStrip(5, 2), 320, 180);
    expect(rects[0]).toEqual({ x: 0, y: 0, width: 16, height: 16, color: '#ffffff' });
    expect(rects[39]).toEqual({ x: 304, y: 16, width: 16, height: 16, color: '#000000' });
    const big = stripRects(encodeStrip(5, 2), 1280, 720);
    expect(big[39]!.x + big[39]!.width).toBe(1280);
    expect(big[39]!.height).toBe(64);
    // A width that 20 does not divide still has no gap.
    const odd = stripRects(encodeStrip(5, 2), 426, 240);
    for (let i = 1; i < 20; i++) expect(odd[i]!.x).toBe(odd[i - 1]!.x + odd[i - 1]!.width);
  });

  test('reads after scaling, blur, noise and compressed contrast', () => {
    const random = seeded(11);
    for (let i = 0; i < 40; i++) {
      const stamp = Math.floor(random() * STAMP_PERIOD);
      const person = i % 32;
      const small = damage(draw(encodeStrip(stamp, person), 640, 360), 640, 360, random);
      expect(readStrip(small, 320, 320, 180)).toEqual({ stamp, person });
    }
  });

  test('takes its threshold from the reference cells', () => {
    for (const lift of [0, 180]) {
      const washed = draw(encodeStrip(123_456, 7), 320, 180).map((v) => lift + v * 0.29);
      expect(readStrip(washed, 320, 320, 180)).toEqual({ stamp: 123_456, person: 7 });
    }
  });

  test('refuses flat pictures and references that are too close', () => {
    expect(readStrip(new Uint8Array(320 * 180), 320, 320, 180)).toBeNull();
    expect(readStrip(new Uint8Array(320 * 180).fill(255), 320, 320, 180)).toBeNull();
    const faint = draw(encodeStrip(77, 3), 320, 180).map((v) => 100 + v / 8);
    expect(readStrip(faint, 320, 320, 180)).toBeNull();
    const inverted = draw(encodeStrip(77, 3), 320, 180).map((v) => 255 - v);
    expect(readStrip(inverted, 320, 320, 180)).toBeNull();
  });

  test('accepts at most 1 in 200 of 10,000 randomly damaged strips', () => {
    const random = seeded(5);
    const width = 40;
    const height = 45;
    let wrong = 0;
    for (let i = 0; i < 10_000; i++) {
      const stamp = Math.floor(random() * STAMP_PERIOD);
      const person = Math.floor(random() * 32);
      const cells = encodeStrip(stamp, person);
      // Any number of the 38 data cells replaced by chance, the references left readable.
      const hit = random();
      for (let c = 2; c < 40; c++) if (random() < hit) cells[c] = random() < 0.5 ? 0 : 1;
      const read = readStrip(draw(cells, width, height), width, width, height);
      if (read && (read.stamp !== stamp || read.person !== person)) wrong++;
    }
    expect(wrong).toBeLessThanOrEqual(50);
  });

  test('unwraps the time across the end of the period', () => {
    const near = 100 * STAMP_PERIOD + 40;
    expect(unwrapStamp(30, near)).toBe(100 * STAMP_PERIOD + 30);
    expect(unwrapStamp(STAMP_PERIOD - 10, near)).toBe(100 * STAMP_PERIOD - 10);
    expect(unwrapStamp(5, near - 50)).toBe(100 * STAMP_PERIOD + 5);
    const now = 1_784_000_123_456;
    expect(unwrapStamp(now % STAMP_PERIOD, now + 900)).toBe(now);
  });
});
