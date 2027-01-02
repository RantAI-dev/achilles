import { STRIP_MAX_TILES, fitGrid, galleryPositions, maxGridTiles, stripPlacement, type GridFit } from './stageLayout';

/** The gap between tiles and between the main area and the strip, in px (Tailwind gap-2). */
export const GAP = 8;
const ASPECT = 16 / 9;

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

/** The gallery's shape: the people that fit, with the rest folded into one "+N" slot. */
export function galleryShape(count: number, width: number, height: number) {
  const cap = maxGridTiles(width, height);
  const folded = count > cap;
  const shownCount = folded ? cap - 1 : count;
  const more = count - shownCount;
  const slots = shownCount + (folded ? 1 : 0);
  return { cap, shownCount, more, fit: fitGrid(slots, width, height) };
}

/**
 * Where the gallery puts its tiles. With `fill`, one column fills the height: on a phone the tiles
 * grow taller instead of leaving bands. Positions are inside the centred box of boxWidth × boxHeight.
 */
export function galleryFit(count: number, width: number, height: number, fill: boolean) {
  const shape = galleryShape(count, width, height);
  const fit: GridFit =
    fill && shape.fit.cols === 1 && shape.fit.tileWidth > 0
      ? { ...shape.fit, tileWidth: width, tileHeight: (height - GAP * (shape.fit.rows - 1)) / shape.fit.rows }
      : shape.fit;
  const slotCount = Math.min(count, shape.shownCount) + (shape.more > 0 ? 1 : 0);
  const positions = fit.tileWidth > 0 ? galleryPositions(slotCount, fit, GAP) : [];
  const boxWidth = fit.cols * fit.tileWidth + GAP * (fit.cols - 1);
  const boxHeight = fit.rows * fit.tileHeight + GAP * (fit.rows - 1);
  return { shape, fit, positions, boxWidth, boxHeight };
}

/**
 * Splits the stage into the main area and the filmstrip. The strip goes right on wide stages and
 * below otherwise (stripPlacement); its size is a quarter of the stage, clamped.
 */
export function splitArea(width: number, height: number, hasStrip: boolean) {
  if (!hasStrip || width <= 0 || height <= 0) {
    return { placement: 'bottom' as const, stripWidth: 0, stripHeight: 0 };
  }
  if (stripPlacement(width, height) === 'right') {
    return { placement: 'right' as const, stripWidth: clamp(width * 0.25, 96, 240), stripHeight: height };
  }
  return { placement: 'bottom' as const, stripWidth: width, stripHeight: clamp(height * 0.25, 72, 140) };
}

/** Tiles never shrink below this width; past it the filmstrip scrolls. */
export const MIN_STRIP_TILE_WIDTH = 112;

/**
 * The floating call window's floor. Its box is about 300 x 169 px, so the tiles must get small
 * enough for every slot to fit beside the shared screen.
 */
export const COMPACT_MIN_STRIP_TILE_WIDTH = 64;

/** The filmstrip's slots: the shown tiles, plus the "+N" tile when some fold away. */
export function stripSlotCount(people: number): number {
  return people > STRIP_MAX_TILES ? STRIP_MAX_TILES + 1 : people;
}

/**
 * A 16:9 tile for each of `count` slots in a `stripWidth` x `stripHeight` box. Tiles start at the
 * box's full size and shrink to fit it. Bottom: the tiles share the width. Right: they share the
 * height. Past the minimum they stop shrinking, and the strip scrolls. `compact` (the floating
 * window) first tries the non-compact size and keeps it whenever every slot fits the box, and only
 * then shrinks toward the compact floor so the slots fit, scrolling past that.
 */
export function stripTileSize(
  placement: 'right' | 'bottom',
  stripWidth: number,
  stripHeight: number,
  count: number,
  compact = false
): { tileWidth: number; tileHeight: number } {
  const n = Math.max(1, count);
  const minWidth = compact ? COMPACT_MIN_STRIP_TILE_WIDTH : MIN_STRIP_TILE_WIDTH;
  if (compact) {
    const plain = stripTileSize(placement, stripWidth, stripHeight, count);
    const fits =
      placement === 'right'
        ? n * plain.tileHeight + GAP * (n - 1) <= stripHeight + 0.001
        : n * plain.tileWidth + GAP * (n - 1) <= stripWidth + 0.001;
    if (fits) return plain;
  }
  if (placement === 'right') {
    const tileHeight = Math.max(
      (minWidth * 9) / 16,
      Math.min((stripWidth * 9) / 16, (stripHeight - GAP * (n - 1)) / n)
    );
    return { tileWidth: tileHeight * ASPECT, tileHeight };
  }
  const tileWidth = Math.max(minWidth, Math.min(stripHeight * ASPECT, (stripWidth - GAP * (n - 1)) / n));
  return { tileWidth, tileHeight: (tileWidth * 9) / 16 };
}

/**
 * The main area and the filmstrip for `slots` strip slots (0 for no strip). The strip takes the
 * size its tiles need, so a shrunk strip gives the space back to the main area.
 */
export function splitStage(width: number, height: number, slots: number, compact = false) {
  const hasStrip = slots > 0;
  const split = splitArea(width, height, hasStrip);
  const tile = stripTileSize(split.placement, split.stripWidth, split.stripHeight, slots, compact);
  const right = split.placement === 'right' && hasStrip;
  const stripWidth = right ? tile.tileWidth : 0;
  const stripHeight = hasStrip && !right ? tile.tileHeight : 0;
  return {
    placement: split.placement,
    tile,
    mainWidth: right ? width - stripWidth - GAP : width,
    mainHeight: right ? height : height - stripHeight - GAP,
  };
}
