import { useRef } from 'react';
import type React from 'react';

/** iOS Safari keeps the left edge for its own back swipe, so a swipe has to start past it. */
const EDGE = 24;
const OPEN_DISTANCE = 72;
const FLICK_DISTANCE = 36;
const FLICK_SPEED = 0.45; // px per ms

/** Places where a sideways drag already means something: fields, sliders, sideways scrollers. */
function ownsSidewaysDrag(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest('input, textarea, [contenteditable="true"], [role="slider"], [data-no-swipe]')) return true;
  for (let el: Element | null = target; el; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1) {
      const overflow = getComputedStyle(el).overflowX;
      if (overflow === 'auto' || overflow === 'scroll') return true;
    }
  }
  return false;
}

/**
 * A rightward swipe across the page opens the side drawer, as in iPhone apps. Mostly vertical
 * drags stay scrolls, and a swipe that starts on something that drags sideways is left alone.
 */
export function usePhoneSwipeOpen(enabled: boolean, onOpen: () => void) {
  const start = useRef<{ x: number; y: number; t: number } | null>(null);
  const handlers: Pick<React.DOMAttributes<HTMLElement>, 'onTouchStart' | 'onTouchMove' | 'onTouchEnd' | 'onTouchCancel'> = {
    onTouchStart: (e) => {
      const touch = e.touches[0];
      // Touch events bubble through portals: a swipe inside a sheet or dialog opened from the page is its own.
      const inPage = e.currentTarget.contains(e.target as Node);
      start.current =
        enabled && inPage && e.touches.length === 1 && touch.clientX > EDGE && !ownsSidewaysDrag(e.target)
          ? { x: touch.clientX, y: touch.clientY, t: e.timeStamp }
          : null;
    },
    onTouchMove: (e) => {
      const s = start.current;
      if (!s) return;
      const touch = e.touches[0];
      const dx = touch.clientX - s.x;
      const dy = Math.abs(touch.clientY - s.y);
      // Once it reads as a scroll or a leftward drag, it stays one.
      if (dy > 12 && dy > Math.abs(dx)) start.current = null;
      else if (dx < -12) start.current = null;
    },
    onTouchEnd: (e) => {
      const s = start.current;
      start.current = null;
      if (!s) return;
      const touch = e.changedTouches[0];
      const dx = touch.clientX - s.x;
      const dy = Math.abs(touch.clientY - s.y);
      if (dx <= dy * 1.5) return;
      const speed = dx / Math.max(1, e.timeStamp - s.t);
      if (dx >= OPEN_DISTANCE || (dx >= FLICK_DISTANCE && speed >= FLICK_SPEED)) onOpen();
    },
    onTouchCancel: () => {
      start.current = null;
    },
  };
  return handlers;
}
