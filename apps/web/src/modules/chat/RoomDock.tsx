import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

const MOVE_MS = 240;
const MOVE_EASING = 'cubic-bezier(0.23, 1, 0.32, 1)';

interface RoomDockProps {
  open: boolean;
  /** Which content is open (a thread, the details, the pins). A change moves focus into the new content. */
  contentKey?: string;
  /** Focus lands in the content's text field instead of the column, so you can type straight away. */
  focusField?: boolean;
  children: React.ReactNode;
}

/** The room header marks the control focus returns to when the element that opened the column is gone. */
const FALLBACK_RETURN = '[data-room-focus-return]';

function focusBack(saved: HTMLElement | null): void {
  const target = saved?.isConnected ? saved : document.querySelector<HTMLElement>(FALLBACK_RETURN);
  target?.focus({ preventScroll: true });
}

/** Closed and open frames: beside the room it grows from no width, on a phone it slides in whole. */
function frames(): [Keyframe, Keyframe] {
  return window.matchMedia('(min-width: 1024px)').matches
    ? [{ width: '0px' }, { width: '340px' }]
    : [{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }];
}

const canMove = (el: HTMLElement) =>
  typeof el.animate === 'function' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * The column to the right of the room, header included, for the thread, the details or the pinned
 * list. From 1024px it pushes the room aside; below that it covers the room, so a tablet with the
 * list beside the room is not squeezed into a sliver.
 * Focus moves in on open and goes back where it was on close.
 */
export const RoomDock: React.FC<RoomDockProps> = ({ open, contentKey, focusField = false, children }) => {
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
    if (!open || !frame) return;
    const active = document.activeElement;
    // Inside the column already, unless the control that switched its content was removed with it.
    if (frame.contains(active) && active !== frame) return;
    if (active instanceof HTMLElement && active !== document.body && !frame.contains(active)) {
      returnFocusRef.current = active;
    }
    frame.focus({ preventScroll: true });
    if (!focusField) return;
    // The composer can mount after the column: the thread's root may have to be fetched first. A
    // closing menu also hands focus back to its trigger after this runs. So the field is settled over a
    // few frames, and a late mount is caught by the observer (a React `autoFocus` would run before the
    // opener is noted above and lose the way back).
    let done = false;
    let tries = 0;
    let raf = 0;
    let observer: MutationObserver | null = null;
    const stop = () => {
      done = true;
      cancelAnimationFrame(raf);
      observer?.disconnect();
    };
    // Focus may still be taken only while it rests on the column frame (or nowhere). The first time it
    // lands anywhere else, the user has chosen a place, so this stops for good.
    const toField = () => {
      if (done) return;
      const field = frame.querySelector<HTMLTextAreaElement>('textarea:not([disabled])');
      const active = document.activeElement;
      if (active !== frame && active !== document.body && active !== null) return stop();
      if (!field) return;
      field.focus({ preventScroll: true });
      stop();
    };
    const onFocusIn = (e: FocusEvent) => {
      if (e.target !== frame) stop();
    };
    document.addEventListener('focusin', onFocusIn);
    toField();
    const settle = () => {
      toField();
      if (!done && ++tries < 20) raf = requestAnimationFrame(settle);
    };
    if (!done) raf = requestAnimationFrame(settle);
    if (!done) {
      observer = new MutationObserver(toField);
      observer.observe(frame, { childList: true, subtree: true });
    }
    const giveUp = window.setTimeout(stop, 10_000);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      stop();
      window.clearTimeout(giveUp);
    };
  }, [open, contentKey, focusField]);

  useLayoutEffect(() => {
    if (open || !mounted) return;
    const frame = frameRef.current;
    const active = document.activeElement;
    if (frame?.contains(active) || active === document.body || active === null) focusBack(returnFocusRef.current);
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
      className="absolute inset-0 z-20 shrink-0 overflow-hidden bg-background outline-none lg:static lg:z-auto lg:w-[340px]"
    >
      {/* Fixed width, so the text does not rewrap while the column grows. */}
      <div className="h-full lg:w-[340px] lg:border-l lg:border-border">{open ? children : contentRef.current}</div>
    </div>
  );
};
