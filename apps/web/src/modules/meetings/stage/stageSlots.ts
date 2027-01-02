import type { MediaParticipantState } from '../../../api/media/mediaSession';
import { phoneSelfBox } from './phoneSelfBox';
import { fitRect, floatingSelfWidth, STRIP_MAX_TILES, type StageLayout } from './stageLayout';
import { GAP, galleryFit, splitStage, stripSlotCount } from './StageLayouts';
import type { StageTileVariant } from './StageTile';

/** One tile's place in the stage's content box (the stage minus its padding). */
export interface StageSlotStyle {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface StageTileSlot {
  participant: MediaParticipantState;
  variant: StageTileVariant;
  style: StageSlotStyle;
  tileWidth: number;
  tileHeight: number;
  labelReserveRight?: number;
  zIndex?: number;
  /** The floating self view's minimize button sits over this slot. */
  showMinimizeSelf?: boolean;
  /** The phone self view carries data-phone-self on its wrapper. */
  phoneSelf?: boolean;
}

export interface StageOverflowSlot {
  count: number;
  style: StageSlotStyle;
}

/**
 * Where the filmstrip sits and how far its tiles run past the visible strip. StageView offsets
 * strip tiles by its scroll amount; the outer stage's overflow-hidden clips the strip ends, and
 * scrolling along the strip axis never overlaps the main area (see stripSlots).
 */
export interface StripViewport {
  left: number;
  top: number;
  width: number;
  height: number;
  axis: 'x' | 'y';
  /** Total length of the strip tiles plus gaps along `axis`. */
  contentLength: number;
  /** Visible length along `axis`. Max scroll is contentLength - viewportLength (min 0). */
  viewportLength: number;
}

/**
 * Where every visible tile sits, as pure data. StageView renders all of them in one flat keyed
 * list, so a tile keeps its React fiber (and its <video> element) when the layout kind changes:
 * joining, leaving, sharing a screen, or resizing only changes these numbers.
 */
export interface StageSlotsPlan {
  /** False before the first measurement: slots carry no size and the container lays out a grid. */
  exact: boolean;
  fallbackCols: number;
  tiles: StageTileSlot[];
  /** The shared screen's rect in the main area, beside the tiles. */
  screen: { participant: MediaParticipantState; style: StageSlotStyle } | null;
  galleryOverflow: StageOverflowSlot | null;
  stripOverflow: StageOverflowSlot | null;
  /** The filmstrip's viewport, or null when no strip is shown. */
  stripViewport: StripViewport | null;
}

const ASPECT = 16 / 9;

interface StripGeometry {
  slots: StageSlotStyle[];
  overflow: StageOverflowSlot | null;
  viewport: StripViewport | null;
}

/**
 * The filmstrip's slot rects (shown tiles, then the "+N" slot), centred in the strip box when
 * they fit and starting at its edge when they overflow, as the scrolling track did.
 */
function stripSlots(
  count: number,
  width: number,
  height: number,
  mainWidth: number,
  mainHeight: number,
  compact: boolean
): StripGeometry {
  const stage = splitStage(width, height, stripSlotCount(count), compact);
  const shownCount = Math.min(count, STRIP_MAX_TILES);
  const slotCount = stripSlotCount(count);
  const { tileWidth, tileHeight } = stage.tile;
  const rects: StageSlotStyle[] = [];
  let viewport: StripViewport | null = null;
  if (stage.placement === 'right') {
    const groupHeight = slotCount * tileHeight + GAP * (slotCount - 1);
    const startY = Math.max(0, (height - groupHeight) / 2);
    for (let i = 0; i < slotCount; i += 1) {
      rects.push({ left: mainWidth + GAP, top: startY + i * (tileHeight + GAP), width: tileWidth, height: tileHeight });
    }
    // Full stage height beside the main area: scrolling top never overlaps main.
    viewport = count > 0 ? { left: mainWidth + GAP, top: 0, width: tileWidth, height, axis: 'y', contentLength: groupHeight, viewportLength: height } : null;
  } else {
    const groupWidth = slotCount * tileWidth + GAP * (slotCount - 1);
    const startX = Math.max(0, (width - groupWidth) / 2);
    for (let i = 0; i < slotCount; i += 1) {
      rects.push({ left: startX + i * (tileWidth + GAP), top: mainHeight + GAP, width: tileWidth, height: tileHeight });
    }
    // Full stage width below the main area: scrolling left never overlaps main.
    viewport = count > 0 ? { left: 0, top: mainHeight + GAP, width, height: tileHeight, axis: 'x', contentLength: groupWidth, viewportLength: width } : null;
  }
  const overflow = count > shownCount ? { count: count - shownCount, style: rects[shownCount] } : null;
  return { slots: rects, overflow, viewport };
}

function stripTileSlots(
  participants: MediaParticipantState[],
  geometry: StripGeometry
): StageTileSlot[] {
  return participants.slice(0, STRIP_MAX_TILES).map((participant, index) => ({
    participant,
    variant: 'strip',
    style: geometry.slots[index],
    tileWidth: geometry.slots[index].width,
    tileHeight: geometry.slots[index].height,
  }));
}

export interface StageSlotsInput {
  layout: StageLayout;
  /** The stage's content box: its outer size minus padding on both sides. */
  width: number;
  height: number;
  /** The stage with its padding, for the phone self view's placement. */
  outer: { width: number; height: number };
  pad: number;
  compact: boolean;
  /** The local participant shown floating over a phone gallery, already out of layout.tiles. */
  phoneSelf: MediaParticipantState | null;
}

export function computeStageSlots({ layout, width, height, outer, pad, compact, phoneSelf }: StageSlotsInput): StageSlotsPlan {
  const empty: StageSlotsPlan = { exact: true, fallbackCols: 1, tiles: [], screen: null, galleryOverflow: null, stripOverflow: null, stripViewport: null };
  if (layout.kind === 'empty') return empty;

  if (layout.kind === 'gallery') {
    const fill = phoneSelf !== null;
    const { shape, fit, positions, boxWidth, boxHeight } = galleryFit(layout.tiles.length, width, height, fill);
    const exact = fit.tileWidth > 0;
    const originX = (width - boxWidth) / 2;
    const originY = (height - boxHeight) / 2;
    const shown = layout.tiles.slice(0, shape.shownCount);
    // Before the first measurement there are no positions; the fallback grid ignores the styles.
    const tiles: StageTileSlot[] = shown.map((participant, index) => ({
      participant,
      variant: 'grid',
      style: {
        left: originX + (positions[index]?.left ?? 0),
        top: originY + (positions[index]?.top ?? 0),
        width: fit.tileWidth,
        height: fit.tileHeight,
      },
      tileWidth: fit.tileWidth,
      tileHeight: fit.tileHeight,
    }));
    const galleryOverflow =
      shape.more > 0 && positions[shown.length]
        ? {
            count: shape.more,
            style: {
              left: originX + positions[shown.length].left,
              top: originY + positions[shown.length].top,
              width: fit.tileWidth,
              height: fit.tileHeight,
            },
          }
        : null;
    if (phoneSelf) {
      const box = phoneSelfBox(layout.tiles.length, outer, pad);
      tiles.push({
        participant: phoneSelf,
        variant: 'self',
        style: { left: width + pad - box.right - box.width, top: box.top - pad, width: box.width, height: box.height },
        tileWidth: box.width,
        tileHeight: box.height,
        zIndex: 20,
        phoneSelf: true,
      });
    }
    return { exact, fallbackCols: Math.max(1, fit.cols), tiles, screen: null, galleryOverflow, stripOverflow: null, stripViewport: null };
  }

  const measured = width > 0 && height > 0;

  if (layout.kind === 'speaker') {
    const stage = splitStage(width, height, stripSlotCount(layout.strip.length), compact);
    const mainFit = fitRect(Math.max(0, stage.mainWidth), Math.max(0, stage.mainHeight), ASPECT);
    const mainLeft = stage.placement === 'right' ? (stage.mainWidth - mainFit.width) / 2 : (width - mainFit.width) / 2;
    const mainTop = stage.placement === 'right' ? (height - mainFit.height) / 2 : (stage.mainHeight - mainFit.height) / 2;
    const geometry = stripSlots(layout.strip.length, width, height, stage.mainWidth, stage.mainHeight, compact);
    const selfWidth = layout.floatingSelf ? floatingSelfWidth(mainFit.width) : 0;
    const tiles: StageTileSlot[] = [
      {
        participant: layout.main,
        variant: 'main',
        style: { left: mainLeft, top: mainTop, width: mainFit.width, height: mainFit.height },
        tileWidth: mainFit.width,
        tileHeight: mainFit.height,
        labelReserveRight: layout.floatingSelf ? selfWidth + 8 : undefined,
      },
      ...stripTileSlots(layout.strip, geometry),
    ];
    if (layout.floatingSelf) {
      const selfHeight = (selfWidth * 9) / 16;
      tiles.push({
        participant: layout.floatingSelf,
        variant: 'self',
        style: {
          left: mainLeft + mainFit.width - selfWidth - 8,
          top: mainTop + mainFit.height - selfHeight - 8,
          width: selfWidth,
          height: selfHeight,
        },
        tileWidth: selfWidth,
        tileHeight: selfHeight,
        zIndex: 20,
        showMinimizeSelf: !compact,
      });
    }
    return { exact: measured, fallbackCols: 1, tiles, screen: null, galleryOverflow: null, stripOverflow: geometry.overflow, stripViewport: geometry.viewport };
  }

  // layout.kind === 'screen'
  const stage = splitStage(width, height, stripSlotCount(layout.strip.length), compact);
  const geometry = stripSlots(layout.strip.length, width, height, stage.mainWidth, stage.mainHeight, compact);
  return {
    exact: measured,
    fallbackCols: 1,
    tiles: stripTileSlots(layout.strip, geometry),
    screen: {
      participant: layout.screen,
      style: { left: 0, top: 0, width: Math.max(0, stage.mainWidth), height: Math.max(0, stage.mainHeight) },
    },
    galleryOverflow: null,
    stripOverflow: geometry.overflow,
    stripViewport: geometry.viewport,
  };
}
