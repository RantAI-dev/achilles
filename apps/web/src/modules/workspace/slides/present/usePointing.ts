/* Clicks, taps and swipes on the show, and whether the bar and the pointer are there. */
import { useMemo, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { useIdleControls } from '../../../meetings/stage/useIdleControls';

const SWIPE = 40;
/** Past this a finger has moved, not tapped. */
const SLIP = 10;

interface Steps {
  next: () => void;
  back: () => void;
  /** A click or a tap on the slide itself. */
  tap: () => void;
}

export function usePointing({ next, back, tap }: Steps) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const ref = useMemo(() => ({ current: root }), [root]);
  // A mouse or keys: the controls rest after a while.
  const awake = useIdleControls(ref, { enabled: true });
  const [finger, setFinger] = useState(false);
  // A finger: what it brought up stays until it taps elsewhere.
  const [held, setHeld] = useState(false);
  const start = useRef<{ x: number; y: number } | null>(null);
  const dragged = useRef(false);

  const inBar = (target: EventTarget) => !!(target as Element).closest('[data-controls]');

  return {
    root,
    setRoot,
    shown: finger ? held : awake,
    hold: () => setHeld(true),
    handlers: {
      onPointerDown(event: PointerEvent) {
        dragged.current = false;
        start.current = { x: event.clientX, y: event.clientY };
        setFinger(event.pointerType === 'touch');
        if (event.pointerType === 'touch' && inBar(event.target)) setHeld(true);
      },
      onPointerUp(event: PointerEvent) {
        const from = start.current;
        start.current = null;
        if (!from || event.pointerType === 'mouse' || inBar(event.target)) return;
        const [dx, dy] = [event.clientX - from.x, event.clientY - from.y];
        if (Math.hypot(dx, dy) <= SLIP) return;
        dragged.current = true;
        if (Math.abs(dx) < SWIPE || Math.abs(dx) <= Math.abs(dy)) setHeld(true);
        else if (dx < 0) next();
        else back();
      },
      onClick(event: MouseEvent) {
        const target = event.target as Element;
        if (dragged.current || inBar(target) || target.closest('a[href]')) return;
        if (finger) setHeld(false);
        tap();
      },
    },
  };
}
