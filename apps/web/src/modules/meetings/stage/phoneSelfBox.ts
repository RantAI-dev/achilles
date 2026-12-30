import { galleryFit } from './StageLayouts';

/** The self view's full size on a phone, 3:4. */
export const PHONE_SELF = { width: 96, height: 128 };
/** How far it sits from the stage's right edge, and the space it keeps from a tile's bottom row. */
const RIGHT = 20;
const MARGIN = 4;
/** A tile's name pill and ⋮ menu sit in its bottom 36 px (bottom-2, 28 px tall). */
const TILE_ROW = 36;
const MIN_HEIGHT = 64;

export interface PhoneSelfBox {
  top: number;
  right: number;
  width: number;
  height: number;
}

/**
 * Where the floating self view goes over the phone gallery: as low as it can without covering any
 * tile's name or ⋮ menu, shrunk to fit that gap. `outer` is the stage with its padding.
 */
export function phoneSelfBox(count: number, outer: { width: number; height: number }, pad: number): PhoneSelfBox {
  const width = outer.width - pad * 2;
  const height = outer.height - pad * 2;
  const { positions, fit, boxWidth, boxHeight } = galleryFit(count, width, height, true);
  const originX = pad + (width - boxWidth) / 2;
  const originY = pad + (height - boxHeight) / 2;
  const selfLeft = outer.width - RIGHT - PHONE_SELF.width;

  // The tile rows under the self view's column, as y ranges to keep clear.
  const bands = positions
    .filter((p) => originX + p.left + fit.tileWidth > selfLeft)
    .map((p) => {
      const bottom = originY + p.top + fit.tileHeight;
      return [bottom - TILE_ROW - MARGIN, bottom + MARGIN] as const;
    })
    .sort((a, b) => a[0] - b[0]);

  // The free gaps between those rows, from the stage's top to its bottom.
  const gaps: [number, number][] = [];
  let from = pad;
  for (const [start, end] of bands) {
    if (start > from) gaps.push([from, start]);
    from = Math.max(from, end);
  }
  if (outer.height - pad > from) gaps.push([from, outer.height - pad]);

  const place = (gap: [number, number], h: number): PhoneSelfBox => ({
    top: gap[1] - h,
    right: RIGHT,
    width: Math.round((h * PHONE_SELF.width) / PHONE_SELF.height),
    height: h,
  });
  // The lowest gap that holds it at a readable size, full size when it can.
  const low = [...gaps].reverse().find(([a, b]) => b - a >= MIN_HEIGHT);
  if (low) return place(low, Math.min(PHONE_SELF.height, Math.floor(low[1] - low[0])));
  return place([pad, outer.height - pad], PHONE_SELF.height);
}
