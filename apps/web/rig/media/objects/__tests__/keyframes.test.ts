import { describe, expect, test } from 'bun:test';
import { batches, sizeOf, tellApart } from '../keyframes';
import { picture } from './writer';

const HD = 1280 * 720;

describe('the check for whole keyframes', () => {
  test('batches stay small in number and in pixels, and leave nothing out', () => {
    const lengths = (count: number, pixels: number): number[] => batches(Array.from({ length: count }, () => pixels)).map((b) => b.length);
    expect(lengths(70, HD)).toEqual([32, 32, 6]);
    expect(lengths(70, 100)).toEqual([32, 32, 6]);
    expect(lengths(20, 4 * HD)).toEqual([8, 8, 4]);
    expect(lengths(2, 100 * HD)).toEqual([1, 1]);
    expect(batches([])).toEqual([]);
    expect(batches(Array.from({ length: 70 }, () => HD)).flat()).toEqual(Array.from({ length: 70 }, (_, i) => i));
  });

  test('halving names exactly the refused ones, whole batches cost one run', async () => {
    const cut = new Set([0, 7, 31, 40, 69]);
    let runs = 0;
    const complaint = async (numbers: number[]): Promise<string | null> => {
      runs++;
      return numbers.some((n) => cut.has(n)) ? 'cut' : null;
    };
    const all = batches(Array.from({ length: 100 }, () => HD));
    const got = await tellApart(all, complaint);
    expect(got.refused.map((r) => r.at)).toEqual([...cut]);
    expect(got.complete).toBe(true);
    runs = 0;
    cut.clear();
    expect((await tellApart(all, complaint)).refused).toEqual([]);
    expect(runs).toBe(4);
  });

  test('stops when the verdict is clear, and says that it did', async () => {
    const bad = async (): Promise<string> => 'cut';
    const many = await tellApart([Array.from({ length: 50 }, (_, i) => i)], bad);
    expect([many.refused.length, many.complete]).toEqual([20, false]);
    const few = await tellApart([Array.from({ length: 20 }, (_, i) => i)], bad);
    expect([few.refused.length, few.complete]).toEqual([20, true]);
  });

  test('the size is in the head of the keyframe', () => {
    expect(sizeOf(picture(true))).toEqual({ width: 640, height: 360 });
  });
});
