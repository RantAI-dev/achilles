import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

const MOVE_MS = 240;
const MOVE_EASING = 'cubic-bezier(0.23, 1, 0.32, 1)';

interface RoomDockProps {
  open: boolean;
  children: React.ReactNode;
}

/** Closed and open frames: beside the room it grows from no width, on a phone it slides in whole. */
function frames(): [Keyframe, Keyframe] {
  return window.matchMedia('(min-width: 768px)').matches
    ? [{ width: '0px' }, { width: '340px' }]
    : [{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }];
}

const canMove = (el: HTMLElement) =>
  typeof el.animate === 'function' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * The column to the right of the room, header included, for the thread, the details or the pinned
 * list. It pushes the room aside instead of covering it; below 768px it covers the whole room.
 * Focus moves in on open and goes back where it was on close.
 */
export const RoomDock: React.FC<RoomDockProps> = ({ open, children }) => {
  const frameRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  // The last open content stays on screen while the column closes.
  const contentRef = useRef<React.ReactNode>(null);
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);

  useLayoutEffect(() => {
    if (open) contentRef.current = children;
  }, [open, children]);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!open || !frame) return;
    if (canMove(frame)) frame.animate(frames(), { duration: MOVE_MS, easing: MOVE_EASING });
  }, [open]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!open || !frame || frame.contains(document.activeElement)) return;
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    frame.focus({ preventScroll: true });
  }, [open]);

  useLayoutEffect(() => {
    if (open || !mounted) return;
    const frame = frameRef.current;
    if (frame?.contains(document.activeElement)) returnFocusRef.current?.focus({ preventScroll: true });
    if (!frame || !canMove(frame)) {
      setMounted(false);
      return;
    }
    const exit = frame.animate(frames().reverse(), { duration: MOVE_MS, easing: MOVE_EASING, fill: 'forwards' });
    // Cancelling rejects `finished`; that is the reopen or unmount below, not an error.
    exit.finished.then(() => setMounted(false), () => {});
    return () => exit.cancel();
  }, [open, mounted]);

  if (!open && !mounted) return null;

  return (
    <div
      ref={frameRef}
      tabIndex={-1}
      inert={!open}
      aria-hidden={!open || undefined}
      className="absolute inset-0 z-20 shrink-0 overflow-hidden bg-background outline-none md:static md:z-auto md:w-[340px]"
    >
      {/* Fixed width, so the text does not rewrap while the column grows. */}
      <div className="h-full md:w-[340px] md:border-l md:border-border">{open ? children : contentRef.current}</div>
    </div>
  );
};
