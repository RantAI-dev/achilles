import { describe, expect, it } from 'bun:test';
import { floatingSelfWidth, galleryPositions } from '../stageLayout';

describe('galleryPositions', () => {
  // A 2-column fit with 100 px tiles and an 8 px gap: the box is 208 px wide.
  const fit2 = { cols: 2, rows: 2, tileWidth: 100, tileHeight: 56.25 };

  it('centres a partial last row: 3 tiles in 2 columns put tile 3 in the middle', () => {
    const positions = galleryPositions(3, fit2, 8);
    expect(positions).toHaveLength(3);
    expect(positions[2].left).toBe((100 + 8) / 2);
    expect(positions[2].top).toBe(56.25 + 8);
  });

  it('leaves a full grid flush left: 4 tiles in 2 columns start every row at 0', () => {
    const positions = galleryPositions(4, fit2, 8);
    expect(positions.map((p) => p.left)).toEqual([0, 108, 0, 108]);
  });

  it('centres the second row of 5 tiles in 3 columns', () => {
    const fit3 = { cols: 3, rows: 2, tileWidth: 100, tileHeight: 56.25 };
    const positions = galleryPositions(5, fit3, 8);
    // Box width 316. Two tiles take 208 px, so the row starts at 54.
    expect(positions[3].left).toBe(54);
    expect(positions[4].left).toBe(54 + 108);
    expect(positions[3].top).toBe(56.25 + 8);
  });

  it('returns no positions for no tiles', () => {
    expect(galleryPositions(0, fit2, 8)).toEqual([]);
  });
});

describe('floatingSelfWidth', () => {
  it('is a quarter of the main tile', () => {
    expect(floatingSelfWidth(600)).toBe(150);
  });

  it('clamps to 72 px on a small main tile and 176 px on a large one', () => {
    expect(floatingSelfWidth(100)).toBe(72);
    expect(floatingSelfWidth(0)).toBe(72);
    expect(floatingSelfWidth(1200)).toBe(176);
  });
});
