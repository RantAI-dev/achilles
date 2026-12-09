import { useLayoutEffect, useSyncExternalStore, type RefObject } from 'react';
import { registerStoreReset } from '../../../store/resetRegistry';

/** The gap kept between the reserved element and the call window. */
const GAP_PX = 8;

// Each reserver is keyed by its own object, so two reservers never overwrite each other.
const reservations = new Map<object, number>();
let bottomInset = 0;
const listeners = new Set<() => void>();

function publish(): void {
  const next = Math.max(0, ...reservations.values());
  if (next === bottomInset) return;
  bottomInset = next;
  for (const listener of [...listeners]) listener();
}

/** Sets or clears one reservation. Several reservations at once: the largest one wins. */
export function setCallWindowReservation(key: object, inset: number | null): void {
  if (inset === null || inset <= 0) reservations.delete(key);
  else reservations.set(key, inset);
  publish();
}

export function resetCallWindowInset(): void {
  reservations.clear();
  publish();
}

registerStoreReset(resetCallWindowInset);

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): number {
  return bottomInset;
}

/** The px the floating call window must keep clear at the bottom of the viewport. */
export function useCallWindowBottomInset(): number {
  return useSyncExternalStore(subscribe, getSnapshot, () => 0);
}

/**
 * While `active`, reserves the space from the element's top edge to the bottom of the viewport
 * (plus a gap), so the floating call window sits above the element rather than over it.
 */
export function useReserveCallWindowBottom(ref: RefObject<HTMLElement | null>, active: boolean): void {
  useLayoutEffect(() => {
    if (!active) return;
    const key = {};
    const measure = () => {
      const element = ref.current;
      if (!element) return;
      const rect = element.getBoundingClientRect();
      // Hidden (display: none, as the phone list hides the page) measures as an empty box at the top.
      if (rect.width === 0 && rect.height === 0) {
        setCallWindowReservation(key, null);
        return;
      }
      setCallWindowReservation(key, Math.max(0, window.innerHeight - rect.top) + GAP_PX);
    };
    measure();

    // The element's size changes with its content (a control wraps), and the viewport resizes.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (ref.current) observer?.observe(ref.current);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      setCallWindowReservation(key, null);
    };
  }, [ref, active]);
}
