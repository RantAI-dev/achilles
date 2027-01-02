import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Minimize2 } from 'lucide-react';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import type { UserProfile } from '../../../types/achilles';
import { cn } from '../../../lib/cn';
import { galleryShape } from './StageLayouts';
import { ScreenShareView } from './ScreenShareView';
import { StageTile, type StageTileVariant } from './StageTile';
import { computeStageLayout, maxGridTiles, type StageViewState } from './stageLayout';
import { computeStageSlots, type StageSlotStyle } from './stageSlots';
import { useActiveSpeaker } from './useActiveSpeaker';
import { useElementSize } from './useElementSize';

export interface StageViewProps {
  snapshot: MediaSessionSnapshot;
  session: MediaSession | null;
  /** Profiles by user id; a participant whose profile is missing is shown by the caller's fallback. */
  userOf: (userId: string) => UserProfile;
  view: StageViewState;
  onViewChange: (next: StageViewState) => void;
  hostUserId?: string;
  /** The stage's outer size. Tests pass it; otherwise the stage measures itself. */
  size?: { width: number; height: number };
  /** The floating call window: always speaker, no tile menus, small avatars. */
  compact?: boolean;
}

/** The stage's padding, in px (Tailwind p-2). The layout math works on the inside. */
const PAD = 8;

const PRESS =
  'transition-[transform,background-color,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100';

function slotStyle(style: StageSlotStyle, zIndex?: number): React.CSSProperties {
  return { position: 'absolute', left: style.left, top: style.top, width: style.width, height: style.height, zIndex };
}

/**
 * The stage for a call or a meeting: it fills the space it is given and picks a layout from the
 * room (auto, speaker, gallery, or the shared screen). Pure layout choices live in stageLayout.ts;
 * this component renders them. Every tile renders in one flat keyed list, so a layout change only
 * moves a tile's slot: the tile (and its <video>) never remounts.
 */
export const StageView: React.FC<StageViewProps> = ({
  snapshot,
  session,
  userOf,
  view,
  onViewChange,
  hostUserId,
  size,
  compact = false,
}) => {
  const measured = useElementSize<HTMLDivElement>();
  const [stripScroll, setStripScroll] = useState(0);
  const touchStartRef = useRef<{ x: number; y: number; scroll: number } | null>(null);
  const outer = size ?? measured.size;
  const width = Math.max(0, outer.width - PAD * 2);
  const height = Math.max(0, outer.height - PAD * 2);
  const activeSpeaker = useActiveSpeaker(snapshot.participants);

  const effective: StageViewState = compact ? { ...view, mode: 'speaker' } : view;
  const participants = snapshot.participants;
  let layout = computeStageLayout({ participants, view: effective, lastSpeakerIdentity: activeSpeaker });
  // A gallery of fewer than two tiles is useless: show the speaker layout instead.
  const cap = maxGridTiles(width, height);
  if (layout.kind === 'gallery' && cap < 2 && participants.length > cap) {
    layout = computeStageLayout({
      participants,
      view: { ...effective, mode: 'speaker' },
      lastSpeakerIdentity: activeSpeaker,
    });
  }

  // On a phone a gallery stacks everyone in one column; you move to a small picture on the right
  // instead, as in Google Meet, so the others get the room. It keeps clear of every name and ⋮ menu.
  const phoneSelf =
    !compact && layout.kind === 'gallery' && width > 0 && width < 480 && layout.tiles.length >= 3
      ? (layout.tiles.find((p) => p.isLocal) ?? null)
      : null;
  if (phoneSelf && layout.kind === 'gallery') layout = { kind: 'gallery', tiles: layout.tiles.filter((p) => p !== phoneSelf) };

  const plan = computeStageSlots({ layout, width, height, outer, pad: PAD, compact, phoneSelf });

  // The filmstrip keeps scrolling itself (tiles keep their <video> identity) by offsetting strip
  // slots along the strip axis; the stage's overflow-hidden clips the ends. Reset to 0 when the
  // strip goes away or flips axis, and clamp whenever the content shrinks.
  const stripViewport = plan.stripViewport;
  const maxStripScroll = stripViewport ? Math.max(0, stripViewport.contentLength - stripViewport.viewportLength) : 0;
  const effectiveStripScroll = Math.min(stripScroll, maxStripScroll);
  useEffect(() => {
    if (stripScroll !== effectiveStripScroll) setStripScroll(effectiveStripScroll);
  }, [stripScroll, effectiveStripScroll]);
  const stripAxisRef = useRef<string | null>(stripViewport?.axis ?? null);
  useEffect(() => {
    const axis = stripViewport?.axis ?? null;
    if (stripAxisRef.current !== axis) {
      stripAxisRef.current = axis;
      setStripScroll(0);
    }
  }, [stripViewport?.axis]);
  const clampStripScroll = (value: number) => Math.min(maxStripScroll, Math.max(0, value));
  const scrollStripBy = (delta: number) => setStripScroll((prev) => clampStripScroll(prev + delta));
  const stripStyle = (style: StageSlotStyle): StageSlotStyle => {
    if (!stripViewport || effectiveStripScroll === 0) return style;
    return stripViewport.axis === 'x' ? { ...style, left: style.left - effectiveStripScroll } : { ...style, top: style.top - effectiveStripScroll };
  };
  const scrollTileIntoView = (style: StageSlotStyle) => {
    if (!stripViewport || maxStripScroll === 0) return;
    const [pos, tileSize] = stripViewport.axis === 'x' ? [style.left, style.width] : [style.top, style.height];
    setStripScroll((prev) => {
      const cur = Math.min(prev, maxStripScroll);
      if (pos < cur) return clampStripScroll(pos);
      if (pos + tileSize > cur + stripViewport.viewportLength) return clampStripScroll(pos + tileSize - stripViewport.viewportLength);
      return cur;
    });
  };
  const onStripWheel = (e: React.WheelEvent) => {
    if (!stripViewport || maxStripScroll === 0) return;
    const raw = stripViewport.axis === 'x' ? e.deltaX || e.deltaY : e.deltaY;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? stripViewport.viewportLength : 1;
    scrollStripBy(raw * unit);
  };
  const onStripTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0] ?? e.changedTouches[0];
    if (t) touchStartRef.current = { x: t.clientX, y: t.clientY, scroll: effectiveStripScroll };
  };
  const onStripTouchMove = (e: React.TouchEvent) => {
    const start = touchStartRef.current;
    const t = e.touches[0] ?? e.changedTouches[0];
    if (!start || !t || !stripViewport) return;
    const delta = stripViewport.axis === 'x' ? start.x - t.clientX : start.y - t.clientY;
    setStripScroll(clampStripScroll(start.scroll + delta));
  };

  const renderTile = (
    participant: (typeof plan.tiles)[number]['participant'],
    variant: StageTileVariant,
    tileWidth?: number,
    tileHeight?: number,
    labelReserveRight?: number
  ) => (
    <StageTile
      participant={participant}
      user={userOf(participant.userId)}
      session={session}
      reactions={snapshot.reactions}
      isHostParticipant={hostUserId !== undefined && participant.userId === hostUserId}
      variant={variant}
      pinned={view.pinnedIdentity === participant.identity}
      compact={compact}
      tileHeight={tileHeight}
      tileWidth={tileWidth}
      labelReserveRight={labelReserveRight}
      onTogglePin={
        compact
          ? undefined
          : () =>
              onViewChange({
                ...view,
                pinnedIdentity: view.pinnedIdentity === participant.identity ? null : participant.identity,
              })
      }
      onHideSelf={
        compact || !participant.isLocal ? undefined : () => onViewChange({ ...view, hideSelf: true })
      }
    />
  );

  const showSelfPill =
    !compact && view.hideSelf && participants.length === 2 && participants.some((p) => p.isLocal) && layout.kind === 'speaker' && layout.floatingSelf === null;

  const exact = plan.exact;

  return (
    <div
      ref={measured.ref}
      role="region"
      aria-label="Stage"
      data-layout={layout.kind}
      data-mode={effective.mode}
      data-cols={layout.kind === 'gallery' ? galleryShape(layout.tiles.length, width, height).fit.cols : undefined}
      className={cn('relative h-full w-full min-h-0 min-w-0 overflow-hidden bg-zinc-950 p-2 text-white')}
    >
      <div
        className={exact ? 'absolute' : 'grid h-full w-full gap-2'}
        style={
          exact
            ? { top: PAD, left: PAD, right: PAD, bottom: PAD }
            : { top: PAD, left: PAD, right: PAD, bottom: PAD, gridTemplateColumns: `repeat(${plan.fallbackCols}, minmax(0, 1fr))` }
        }
      >
        {plan.tiles.map((slot) => (
          <div
            key={slot.participant.identity}
            data-phone-self={slot.phoneSelf ? '' : undefined}
            data-strip-tile={slot.variant === 'strip' ? '' : undefined}
            onWheel={slot.variant === 'strip' ? onStripWheel : undefined}
            onTouchStart={slot.variant === 'strip' ? onStripTouchStart : undefined}
            onTouchMove={slot.variant === 'strip' ? onStripTouchMove : undefined}
            onFocus={slot.variant === 'strip' ? () => scrollTileIntoView(slot.style) : undefined}
            className={cn(
              'min-h-0 min-w-0',
              slot.variant === 'strip' && 'touch-none',
              slot.variant === 'self' && 'group/self relative overflow-hidden rounded-xl shadow-lg ring-1 ring-white/10'
            )}
            style={exact ? slotStyle(slot.variant === 'strip' ? stripStyle(slot.style) : slot.style, slot.zIndex) : undefined}
          >
            {renderTile(slot.participant, slot.variant, slot.tileWidth, slot.tileHeight, slot.labelReserveRight)}
            {slot.showMinimizeSelf && (
              <button
                type="button"
                aria-label="Minimize my view"
                onClick={() => onViewChange({ ...view, hideSelf: true })}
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
        ))}
        {plan.screen && (
          <div key={`screen:${plan.screen.participant.identity}`} className="min-h-0 min-w-0" style={exact ? slotStyle(plan.screen.style) : undefined}>
            <ScreenShareView
              screen={plan.screen.participant}
              sharerName={userOf(plan.screen.participant.userId).name}
              session={session}
              width={plan.screen.style.width}
              height={plan.screen.style.height}
            />
          </div>
        )}
        {plan.galleryOverflow && (
          <div key="gallery-overflow" className="min-h-0 min-w-0" style={exact ? slotStyle(plan.galleryOverflow.style) : undefined}>
            <button
              type="button"
              aria-label={`${plan.galleryOverflow.count} more people`}
              onClick={() => onViewChange({ ...view, mode: 'speaker' })}
              className={cn(
                'flex h-full w-full items-center justify-center rounded-xl bg-zinc-800 text-lg font-semibold text-white outline-none hover:bg-zinc-700 focus-visible:ring-2 focus-visible:ring-ring',
                PRESS
              )}
            >
              +{plan.galleryOverflow.count}
            </button>
          </div>
        )}
        {plan.stripOverflow && (
          <div
            key="strip-overflow"
            data-strip-tile=""
            onWheel={onStripWheel}
            onTouchStart={onStripTouchStart}
            onTouchMove={onStripTouchMove}
            className="flex shrink-0 touch-none items-center justify-center rounded-xl bg-zinc-800 text-sm font-semibold text-white"
            style={exact ? slotStyle(stripStyle(plan.stripOverflow.style)) : { width: plan.stripOverflow.style.width, height: plan.stripOverflow.style.height }}
          >
            +{plan.stripOverflow.count}
          </div>
        )}
        {exact && stripViewport && maxStripScroll > 0 && (() => {
          const atStart = effectiveStripScroll <= 0;
          const atEnd = effectiveStripScroll >= maxStripScroll;
          return (
            <>
              <button
                type="button"
                aria-label="Previous participants"
                aria-disabled={atStart}
                onClick={() => {
                  if (!atStart) scrollStripBy(-stripViewport.viewportLength);
                }}
                className={cn(
                  'absolute z-30 inline-flex h-8 w-8 items-center justify-center rounded-full bg-zinc-800/95 text-white shadow-lg outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  atStart ? 'cursor-default opacity-40' : 'hover:bg-zinc-700',
                  PRESS
                )}
                style={{
                  position: 'absolute',
                  left: stripViewport.left,
                  top: stripViewport.top,
                  width: 32,
                  height: 32,
                }}
              >
                {stripViewport.axis === 'x' ? (
                  <ChevronLeft aria-hidden="true" className="h-4 w-4" />
                ) : (
                  <ChevronUp aria-hidden="true" className="h-4 w-4" />
                )}
              </button>
              <button
                type="button"
                aria-label="Next participants"
                aria-disabled={atEnd}
                onClick={() => {
                  if (!atEnd) scrollStripBy(stripViewport.viewportLength);
                }}
                className={cn(
                  'absolute z-30 inline-flex h-8 w-8 items-center justify-center rounded-full bg-zinc-800/95 text-white shadow-lg outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  atEnd ? 'cursor-default opacity-40' : 'hover:bg-zinc-700',
                  PRESS
                )}
                style={{
                  position: 'absolute',
                  left: stripViewport.axis === 'x' ? stripViewport.left + stripViewport.width - 32 : stripViewport.left,
                  top: stripViewport.axis === 'x' ? stripViewport.top : stripViewport.top + stripViewport.height - 32,
                  width: 32,
                  height: 32,
                }}
              >
                {stripViewport.axis === 'x' ? (
                  <ChevronRight aria-hidden="true" className="h-4 w-4" />
                ) : (
                  <ChevronDown aria-hidden="true" className="h-4 w-4" />
                )}
              </button>
            </>
          );
        })()}
        {showSelfPill && (
          <button
            type="button"
            onClick={() => onViewChange({ ...view, hideSelf: false })}
            className={cn(
              'absolute right-2 bottom-2 z-20 rounded-full bg-zinc-800/95 px-3 py-1.5 text-xs font-medium text-white shadow-lg outline-none hover:bg-zinc-700 focus-visible:ring-2 focus-visible:ring-ring',
              PRESS
            )}
          >
            Show my view
          </button>
        )}
      </div>
    </div>
  );
};
