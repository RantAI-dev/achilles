import React from 'react';
import { Minimize2 } from 'lucide-react';
import type { MediaParticipantState } from '../../../api/media/mediaSession';
import { cn } from '../../../lib/cn';
import { ScreenShareView } from './ScreenShareView';
import type { StageTileVariant } from './StageTile';
import {
  STRIP_MAX_TILES,
  fitGrid,
  fitRect,
  floatingSelfWidth,
  galleryPositions,
  maxGridTiles,
  stripPlacement,
  type GridFit,
} from './stageLayout';
import type { MediaSession } from '../../../api/media/mediaSession';

/** The gap between tiles and between the main area and the strip, in px (Tailwind gap-2). */
export const GAP = 8;
const ASPECT = 16 / 9;
const PRESS =
  'transition-[transform,background-color,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100';

/**
 * Renders one person's tile. StageView supplies it, so the layouts stay free of view state.
 * `labelReserveRight` keeps the name pill clear of the floating self view on the main tile.
 */
export type TileRenderer = (
  participant: MediaParticipantState,
  variant: StageTileVariant,
  options?: { labelReserveRight?: number; tileHeight?: number; tileWidth?: number }
) => React.ReactNode;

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

export const GalleryLayout: React.FC<{
  tiles: MediaParticipantState[];
  width: number;
  height: number;
  renderTile: TileRenderer;
  onMore: () => void;
  /** See galleryFit. */
  fill?: boolean;
}> = ({ tiles, width, height, renderTile, onMore, fill = false }) => {
  const { shape, fit, positions, boxWidth, boxHeight } = galleryFit(tiles.length, width, height, fill);
  const shown = tiles.slice(0, shape.shownCount);
  const exact = fit.tileWidth > 0;
  // Before the first measurement the box has no size, so the grid lets the browser place the tiles.
  const cellStyle = (index: number): React.CSSProperties | undefined =>
    exact
      ? {
          position: 'absolute',
          left: positions[index].left,
          top: positions[index].top,
          width: fit.tileWidth,
          height: fit.tileHeight,
        }
      : undefined;
  return (
    <div className="flex h-full w-full items-center justify-center">
      <div
        className={exact ? 'relative' : 'grid gap-2'}
        style={
          exact
            ? { width: boxWidth, height: boxHeight }
            : { width: '100%', height: '100%', gridTemplateColumns: `repeat(${fit.cols}, minmax(0, 1fr))` }
        }
      >
        {shown.map((p, index) => (
          <div key={p.identity} className="min-h-0 min-w-0" style={cellStyle(index)}>
            {renderTile(p, 'grid', exact ? { tileWidth: fit.tileWidth, tileHeight: fit.tileHeight } : undefined)}
          </div>
        ))}
        {shape.more > 0 && (
          <div className="min-h-0 min-w-0" style={cellStyle(shown.length)}>
            <button
              type="button"
              aria-label={`${shape.more} more people`}
              onClick={onMore}
              className={cn(
                'flex h-full w-full items-center justify-center rounded-xl bg-zinc-800 text-lg font-semibold text-white outline-none hover:bg-zinc-700 focus-visible:ring-2 focus-visible:ring-ring',
                PRESS
              )}
            >
              +{shape.more}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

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

/** Tiles in the filmstrip, at 16:9, then one "+N" when there are more than STRIP_MAX_TILES. */
export const Filmstrip: React.FC<{
  tiles: MediaParticipantState[];
  placement: 'right' | 'bottom';
  tileWidth: number;
  tileHeight: number;
  renderTile: TileRenderer;
}> = ({ tiles, placement, tileWidth, tileHeight, renderTile }) => {
  const shown = tiles.slice(0, STRIP_MAX_TILES);
  const more = tiles.length - shown.length;
  const right = placement === 'right';
  return (
    <div
      data-slot="filmstrip"
      className={cn(
        'flex shrink-0 gap-2 overflow-auto',
        right ? 'flex-col' : 'flex-row'
      )}
      style={{ width: right ? tileWidth : undefined, height: right ? undefined : tileHeight }}
    >
      {/*
       * Auto margins centre the tiles when they fit, and fall to 0 when they overflow, so scrolling
       * still starts at the first tile (justify-center would put the first tiles out of reach).
       */}
      <div
        data-slot="filmstrip-track"
        className={cn('flex gap-2', right ? 'h-max my-auto flex-col' : 'w-max mx-auto flex-row')}
      >
        {shown.map((p) => (
          <div key={p.identity} className="shrink-0" style={{ width: tileWidth, height: tileHeight }}>
            {renderTile(p, 'strip', { tileWidth, tileHeight })}
          </div>
        ))}
        {more > 0 && (
          <div
            className="flex shrink-0 items-center justify-center rounded-xl bg-zinc-800 text-sm font-semibold text-white"
            style={{ width: tileWidth, height: tileHeight }}
          >
            +{more}
          </div>
        )}
      </div>
    </div>
  );
};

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

export const SpeakerLayout: React.FC<{
  width: number;
  height: number;
  main: MediaParticipantState;
  strip: MediaParticipantState[];
  floatingSelf: MediaParticipantState | null;
  renderTile: TileRenderer;
  showSelfPill: boolean;
  onShowSelf: () => void;
  /** Omit for the floating call window, whose self tile is too small for a button. */
  onMinimizeSelf?: () => void;
  /** The floating call window: its filmstrip tiles may go smaller so every slot fits. */
  compact?: boolean;
}> = ({ width, height, main, strip, floatingSelf, renderTile, showSelfPill, onShowSelf, onMinimizeSelf, compact = false }) => {
  const stage = splitStage(width, height, stripSlotCount(strip.length), compact);
  const mainFit = fitRect(Math.max(0, stage.mainWidth), Math.max(0, stage.mainHeight), ASPECT);
  const selfWidth = floatingSelf ? floatingSelfWidth(mainFit.width) : 0;
  return (
    <div className={cn('flex h-full w-full', stage.placement === 'right' ? 'flex-row' : 'flex-col')} style={{ gap: GAP }}>
      <div className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center">
        <div className="relative shrink-0" style={{ width: mainFit.width, height: mainFit.height }}>
          {renderTile(main, 'main', {
            labelReserveRight: floatingSelf ? selfWidth + 8 : undefined,
            tileWidth: mainFit.width,
            tileHeight: mainFit.height,
          })}
          {/* Over the main tile's corner (Google Meet), so it never drifts into the bar below. */}
          {floatingSelf && (
            <div
              className="group/self absolute right-2 bottom-2 z-20 overflow-hidden rounded-xl shadow-lg"
              style={{ width: selfWidth, height: (selfWidth * 9) / 16 }}
            >
              {renderTile(floatingSelf, 'self', { tileWidth: selfWidth, tileHeight: (selfWidth * 9) / 16 })}
              {onMinimizeSelf && (
                <button
                  type="button"
                  aria-label="Minimize my view"
                  onClick={onMinimizeSelf}
                  className={cn(
                    'absolute top-1 right-1 z-30 inline-flex h-6 w-6 items-center justify-center rounded-md bg-black/60 text-white outline-none backdrop-blur-sm hover:bg-black/80 focus-visible:ring-2 focus-visible:ring-ring',
                    'opacity-100 sm:opacity-0 sm:group-hover/self:opacity-100 sm:focus-visible:opacity-100',
                    PRESS
                  )}
                >
                  <Minimize2 aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}
        </div>
        {showSelfPill && (
          <button
            type="button"
            onClick={onShowSelf}
            className={cn(
              'absolute right-2 bottom-2 z-20 rounded-full bg-zinc-800/95 px-3 py-1.5 text-xs font-medium text-white shadow-lg outline-none hover:bg-zinc-700 focus-visible:ring-2 focus-visible:ring-ring',
              PRESS
            )}
          >
            Show my view
          </button>
        )}
      </div>
      {strip.length > 0 && (
        <Filmstrip
          tiles={strip}
          placement={stage.placement}
          tileWidth={stage.tile.tileWidth}
          tileHeight={stage.tile.tileHeight}
          renderTile={renderTile}
        />
      )}
    </div>
  );
};

/** The shared screen in the main area, the people in the filmstrip. */
export const ScreenLayout: React.FC<{
  width: number;
  height: number;
  screen: MediaParticipantState;
  sharerName: string;
  strip: MediaParticipantState[];
  session: MediaSession | null;
  renderTile: TileRenderer;
  /** The floating call window: its filmstrip tiles may go smaller so every slot fits. */
  compact?: boolean;
}> = ({ width, height, screen, sharerName, strip, session, renderTile, compact = false }) => {
  const stage = splitStage(width, height, stripSlotCount(strip.length), compact);
  return (
    <div className={cn('flex h-full w-full', stage.placement === 'right' ? 'flex-row' : 'flex-col')} style={{ gap: GAP }}>
      <div className="flex min-h-0 min-w-0 flex-1">
        <ScreenShareView
          screen={screen}
          sharerName={sharerName}
          session={session}
          width={Math.max(0, stage.mainWidth)}
          height={Math.max(0, stage.mainHeight)}
        />
      </div>
      <Filmstrip
        tiles={strip}
        placement={stage.placement}
        tileWidth={stage.tile.tileWidth}
        tileHeight={stage.tile.tileHeight}
        renderTile={renderTile}
      />
    </div>
  );
};
