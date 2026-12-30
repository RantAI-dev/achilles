import { describe, expect, it } from 'bun:test';
import { barFits } from '../controlBarFit';

describe('barFits', () => {
  // A host before join: about 589 px of centre buttons, 120 px for Participants + Host controls.
  it('wraps a 500 px bar, which the old 480 px rule kept on one row and cut off', () => {
    expect(barFits(500, 589, 120)).toBe(false);
    expect(barFits(700, 589, 120)).toBe(false);
  });

  it('keeps one row when the side zones fit beside the centre', () => {
    expect(barFits(1280, 589, 120)).toBe(true);
    expect(barFits(589 + 48 + 240, 589, 120)).toBe(true);
    expect(barFits(589 + 48 + 239, 589, 120)).toBe(false);
  });
});
