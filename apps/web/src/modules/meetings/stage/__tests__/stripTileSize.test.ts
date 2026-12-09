import { describe, expect, it } from 'bun:test';
import { GAP, splitStage, stripTileSize } from '../StageLayouts';

const ASPECT = 16 / 9;
const MIN_TILE_WIDTH = 112;
const COMPACT_MIN_TILE_WIDTH = 64;
const COMPACT_MIN_TILE_HEIGHT = 36;

describe('stripTileSize', () => {
  it('keeps a 16:9 tile at the strip height when the tiles fit', () => {
    const size = stripTileSize('bottom', 800, 140, 2);
    expect(size.tileWidth).toBeCloseTo(140 * ASPECT, 5);
    expect(size.tileHeight).toBeCloseTo(140, 5);
  });

  it('shrinks three bottom tiles to fit a 546 px strip', () => {
    const size = stripTileSize('bottom', 546, 140, 3);
    expect(3 * size.tileWidth + GAP * 2).toBeLessThanOrEqual(546 + 0.001);
    expect(size.tileWidth).toBeLessThan(140 * ASPECT);
    expect(size.tileHeight).toBeCloseTo((size.tileWidth * 9) / 16, 5);
  });

  it('holds 30 bottom tiles at the minimum width, so the strip scrolls', () => {
    const size = stripTileSize('bottom', 546, 140, 30);
    expect(size.tileWidth).toBe(MIN_TILE_WIDTH);
    expect(size.tileHeight).toBeCloseTo((MIN_TILE_WIDTH * 9) / 16, 5);
  });

  it('shrinks right-hand tiles to fit the stage height, keeping the column width', () => {
    const three = stripTileSize('right', 240, 600, 3);
    expect(three.tileWidth).toBe(240);
    const four = stripTileSize('right', 240, 300, 4);
    expect(4 * four.tileHeight + GAP * 3).toBeLessThanOrEqual(300 + 0.001);
    expect(four.tileHeight).toBeLessThan((240 * 9) / 16);
    expect(four.tileWidth).toBeCloseTo((four.tileHeight * 16) / 9, 5);
  });

  it('holds 30 right-hand tiles at the minimum height, so the strip scrolls', () => {
    const size = stripTileSize('right', 240, 300, 30);
    expect(size.tileHeight).toBeCloseTo((MIN_TILE_WIDTH * 9) / 16, 5);
  });

  it('compact: fits three right-hand tiles and their gaps in a 153 px stage', () => {
    const size = stripTileSize('right', 96, 153, 3, true);
    expect(3 * size.tileHeight + GAP * 2).toBeLessThanOrEqual(153 + 0.001);
    expect(size.tileHeight).toBeGreaterThanOrEqual(COMPACT_MIN_TILE_HEIGHT - 0.001);
    expect(size.tileWidth).toBeCloseTo((size.tileHeight * 16) / 9, 5);
  });

  it('compact: shrinks bottom tiles to fit the width, down to the compact floor', () => {
    const size = stripTileSize('bottom', 220, 72, 3, true);
    expect(3 * size.tileWidth + GAP * 2).toBeLessThanOrEqual(220 + 0.001);
    expect(size.tileWidth).toBeLessThan(MIN_TILE_WIDTH);
    expect(size.tileWidth).toBeGreaterThanOrEqual(COMPACT_MIN_TILE_WIDTH - 0.001);
    expect(size.tileHeight).toBeCloseTo((size.tileWidth * 9) / 16, 5);
  });

  it('compact: holds 30 right-hand tiles at the compact floor, so the strip scrolls', () => {
    const size = stripTileSize('right', 96, 153, 30, true);
    expect(size.tileWidth).toBeCloseTo(COMPACT_MIN_TILE_WIDTH, 5);
    expect(size.tileHeight).toBeCloseTo(COMPACT_MIN_TILE_HEIGHT, 5);
  });

  it('compact: holds 30 bottom tiles at the compact floor, so the strip scrolls', () => {
    const size = stripTileSize('bottom', 220, 72, 30, true);
    expect(size.tileWidth).toBeCloseTo(COMPACT_MIN_TILE_WIDTH, 5);
    expect(size.tileHeight).toBeCloseTo(COMPACT_MIN_TILE_HEIGHT, 5);
  });

  it('keeps the full-size floor when not compact', () => {
    const size = stripTileSize('right', 96, 153, 3);
    expect(size.tileHeight).toBeCloseTo((MIN_TILE_WIDTH * 9) / 16, 5);
  });

  it('compact: keeps the non-compact 112 px tiles for two slots in the 300 x 169 floating window', () => {
    // The stage inside the padding is 284 x 153; the right strip box is 96 px wide.
    const size = stripTileSize('right', 96, 153, 2, true);
    expect(size.tileWidth).toBeCloseTo(MIN_TILE_WIDTH, 5);
    expect(size.tileHeight).toBeCloseTo((MIN_TILE_WIDTH * 9) / 16, 5);
    expect(2 * size.tileHeight + GAP).toBeLessThanOrEqual(153 + 0.001);
    const stage = splitStage(284, 153, 2, true);
    expect(stage.tile.tileWidth).toBeCloseTo(MIN_TILE_WIDTH, 5);
    expect(stage.mainWidth).toBe(284 - MIN_TILE_WIDTH - GAP);
  });

  it('compact: keeps the non-compact bottom tiles when they fit', () => {
    const compact = stripTileSize('bottom', 800, 140, 2, true);
    const plain = stripTileSize('bottom', 800, 140, 2);
    expect(compact.tileWidth).toBeCloseTo(plain.tileWidth, 5);
    expect(compact.tileHeight).toBeCloseTo(plain.tileHeight, 5);
  });

  it('compact: shrinks three slots with a screen share to fit the height', () => {
    const size = stripTileSize('right', 96, 153, 3, true);
    expect(size.tileHeight).toBeCloseTo((153 - GAP * 2) / 3, 5);
    expect(size.tileWidth).toBeCloseTo(((153 - GAP * 2) / 3) * ASPECT, 5);
    expect(size.tileWidth).toBeLessThan(MIN_TILE_WIDTH);
    expect(3 * size.tileHeight + GAP * 2).toBeLessThanOrEqual(153 + 0.001);
  });
});
