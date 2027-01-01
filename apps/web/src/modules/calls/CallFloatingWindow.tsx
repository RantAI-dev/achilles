import React, { useLayoutEffect, useRef, useState } from 'react';
import { GripVertical, Maximize2, MessageSquare } from 'lucide-react';
import type { MediaSessionSnapshot } from '../../api/media/mediaSession';
import type { UserProfile } from '../../types/achilles';
import { cn } from '../../lib/cn';
import { ConnectionQualityBadge } from '../meetings/stage/ConnectionQualityBadge';
import { StageView } from '../meetings/stage/StageView';
import { ControlButton } from '../meetings/stage/controls/ControlButton';
import type { StageViewState } from '../meetings/stage/stageLayout';
import { usePictureInPicture } from '../meetings/stage/usePictureInPicture';
import { CallDeviceButtons, CallHangUp, type FloatingCallBarState } from './CallControls';
import { nextCorner, snapCorner, type CallCorner } from './state/callView';
import { useCallWindowBottomInset } from './state/callWindowInset';

const CORNER_CLASS: Record<CallCorner, string> = {
  tl: 'top-4 left-4',
  tr: 'top-4 right-4',
  bl: 'bottom-4 left-4',
  br: 'bottom-4 right-4',
};

/** Below this the reserved strip is only the window's own margin, so the corner stays as it is. */
const BOTTOM_LIFT_MIN_PX = 16;

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
}

export interface CallFloatingWindowProps {
  title: string;
  /** The call timer, already formatted. */
  elapsed: string;
  corner: CallCorner;
  snapshot: MediaSessionSnapshot;
  userOf: (userId: string) => UserProfile;
  stage: StageViewState;
  onStageChange: (next: StageViewState) => void;
  bar: FloatingCallBarState;
  onCorner: (corner: CallCorner) => void;
  onExpand: () => void;
  /** Accessible names for the window chrome; each falls back to the call wording. */
  labels?: { window?: string; move?: string; expand?: string; leave?: string; leaveText?: string };
  /** Extra status shown in the header, beside the title (a recording mark). */
  status?: React.ReactNode;
  /** Extra content above the footer (recording consent lines). */
  children?: React.ReactNode;
  /** Opens Chat on the call's conversation. Absent hides the button (no Chat access, the conversation is not in the list, or Chat already shows it). */
  onOpenChat?: () => void;
}

/**
 * The small call window (Google Meet's and Lark's mini window). The handle drags it; on release
 * it snaps to the nearest corner and glides there. Arrow keys on the handle move it to the
 * neighbouring corner.
 */
export const CallFloatingWindow: React.FC<CallFloatingWindowProps> = ({
  title,
  elapsed,
  corner,
  snapshot,
  userOf,
  stage,
  onStageChange,
  bar,
  onCorner,
  onExpand,
  onOpenChat,
  labels,
  status,
  children,
}) => {
  const windowLabel = labels?.window ?? 'Call window';
  const moveLabel = labels?.move ?? 'Move call window';
  const expandLabel = labels?.expand ?? 'Expand call';
  const leaveLabel = labels?.leave ?? 'Hang up';
  const leaveText = labels?.leaveText ?? 'Hang up';
  const cardRef = useRef<HTMLElement | null>(null);
  const drag = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const [offset, setOffset] = useState<{ x: number; y: number } | null>(null);
  // Where the card was before a snap or a key move. The next layout pass glides from there.
  const flipFrom = useRef<DOMRect | null>(null);
  usePictureInPicture(cardRef, true);
  const bottomInset = useCallWindowBottomInset();
  // A bottom window moves up over the strip the page reserves (the meeting control bar).
  const liftsAboveStrip = (corner === 'bl' || corner === 'br') && bottomInset > BOTTOM_LIFT_MIN_PX;

  useLayoutEffect(() => {
    const from = flipFrom.current;
    flipFrom.current = null;
    const card = cardRef.current;
    if (!from || !card || prefersReducedMotion()) return;
    const to = card.getBoundingClientRect();
    const dx = from.left - to.left;
    const dy = from.top - to.top;
    if (dx === 0 && dy === 0) return;
    card.style.transition = 'none';
    card.style.transform = `translate(${dx}px, ${dy}px)`;
    void card.offsetWidth;
    card.style.transition = '';
    card.style.transform = '';
  });

  // Ends a drag. A release snaps to the corner nearest the pointer; a cancel keeps the corner.
  const endDrag = (e: React.PointerEvent<HTMLButtonElement>, snap: boolean) => {
    const current = drag.current;
    if (!current || current.pointerId !== e.pointerId) return;
    drag.current = null;
    flipFrom.current = cardRef.current?.getBoundingClientRect() ?? null;
    setOffset(null);
    if (snap) onCorner(snapCorner(e.clientX, e.clientY, window.innerWidth, window.innerHeight));
  };

  const handleProps = {
    onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY };
      setOffset({ x: 0, y: 0 });
    },
    onPointerMove: (e: React.PointerEvent<HTMLButtonElement>) => {
      const current = drag.current;
      if (!current || current.pointerId !== e.pointerId) return;
      setOffset({ x: e.clientX - current.x, y: e.clientY - current.y });
    },
    onPointerUp: (e: React.PointerEvent<HTMLButtonElement>) => endDrag(e, true),
    onPointerCancel: (e: React.PointerEvent<HTMLButtonElement>) => endDrag(e, false),
    onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
      const next = nextCorner(corner, e.key);
      if (next === corner) return;
      e.preventDefault();
      flipFrom.current = cardRef.current?.getBoundingClientRect() ?? null;
      onCorner(next);
    },
  };

  const ownQuality = snapshot.participants.find((p) => p.isLocal)?.connectionQuality;

  return (
    <section
      ref={cardRef}
      aria-label={windowLabel}
      style={{
        ...(offset ? { transform: `translate3d(${offset.x}px, ${offset.y}px, 0)` } : {}),
        ...(liftsAboveStrip ? { bottom: bottomInset } : {}),
      }}
      className={cn(
        'fixed z-40 flex w-[min(20rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl bg-zinc-950 text-white shadow-2xl ring-1 ring-white/10',
        'transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
        offset && 'select-none transition-none',
        CORNER_CLASS[corner]
      )}
    >
      <header className="flex items-center gap-2 px-3 pb-1.5 pt-2.5">
        <ControlButton
          icon={GripVertical}
          aria-label={moveLabel}
          className="h-8 w-8 touch-none cursor-grab active:cursor-grabbing"
          {...handleProps}
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{title}</p>
          <p className="tabular-nums text-xs text-zinc-400">{elapsed}</p>
        </div>
        {onOpenChat && (
          <ControlButton icon={MessageSquare} aria-label="Open chat" className="h-8 w-8" onClick={onOpenChat} />
        )}
        {status}
        <ControlButton icon={Maximize2} aria-label={expandLabel} className="h-8 w-8" onClick={onExpand} />
      </header>
      <div className="relative aspect-video w-full">
        <div className="absolute inset-0">
          <StageView
            snapshot={snapshot}
            session={bar.media}
            userOf={userOf}
            view={stage}
            onViewChange={onStageChange}
            compact
          />
        </div>
      </div>
      {/* Your own tile shows no mark in here (it is often too short), so the window says it. */}
      {ownQuality && (
        <div className="px-3 pt-2">
          <ConnectionQualityBadge quality={ownQuality} isLocal />
        </div>
      )}
      {bar.notice && (
        <p role="status" className="px-3 pt-2 text-xs text-zinc-300">
          {bar.notice}
        </p>
      )}
      {children}
      <footer className="flex items-center justify-between gap-2 px-3 pb-3 pt-2.5">
        <CallDeviceButtons bar={bar} compact />
        <CallHangUp onHangUp={bar.onHangUp} label={leaveLabel} text={leaveText} />
      </footer>
    </section>
  );
};
