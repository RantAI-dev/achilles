import { describe, expect, test } from 'bun:test';
import { isSharp, SHARP_CONTRAST, shareNumbers } from '../shareNumbers';
import { screen, start } from './made';

const GOOD = SHARP_CONTRAST + 0.01;
const BLURRED = SHARP_CONTRAST - 0.01;

/** Blurred and small first, sharp from 1800 ms on, blurred for 1 s at 5000, and no picture for 1100 ms before 11000. */
const share = [screen(-500, 1920, 1), screen(800, 960, GOOD)];
for (let at = 900; at < 1800; at += 100) share.push(screen(at, 960, GOOD));
for (let at = 1800; at < 25_000; at += 100) {
  if (at >= 10_000 && at < 11_000) continue;
  share.push(screen(at, 1920, at >= 5000 && at < 6000 ? BLURRED : GOOD));
}

describe('the numbers of one share', () => {
  test('count from the command, and over the 20 s from the first picture', () => {
    const numbers = shareNumbers(share, start(0, 20_800));
    expect(numbers.firstPictureMs).toBe(800);
    expect(numbers.sharpMs).toBe(1800);
    // Small until 1800, blurred for a second later: the standing picture was sharp.
    expect(numbers.notSharpMs).toBe(2000);
    expect(numbers.frozenMs).toBe(1100);
    expect(numbers.contrast).toBeCloseTo(GOOD, 5);
  });

  test('want the full width and enough of the stripes, both', () => {
    const never = [screen(800, 960, 1), screen(900, 1920, BLURRED)];
    expect(shareNumbers(never, start(0, 20_800)).sharpMs).toBeNull();
    expect(shareNumbers(never, start(0, 20_800)).notSharpMs).toBe(20_000);
  });

  test('take 0.8 of the stripes for sharp, and no less', () => {
    expect(isSharp(screen(0, 1920, 0.8))).toBe(true);
    expect(isSharp(screen(0, 1920, 0.79))).toBe(false);
  });

  test('leave a full width picture without a contrast out of the median contrast', () => {
    const bare = { ...screen(900, 1920, 0), contrast: undefined };
    expect(shareNumbers([screen(800, 1920, 0.9), bare], start(0, 20_800)).contrast).toBe(0.9);
    expect(shareNumbers([bare], start(0, 20_800)).contrast).toBeNull();
  });

  test('are all unknown without a picture after the command', () => {
    expect(shareNumbers(share, start(30_000, 50_000))).toEqual({
      firstPictureMs: null, sharpMs: null, notSharpMs: null, frozenMs: null, contrast: null,
    });
  });
});
