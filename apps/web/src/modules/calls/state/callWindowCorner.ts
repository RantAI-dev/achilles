import { useSyncExternalStore } from 'react';
import { registerStoreReset } from '../../../store/resetRegistry';
import type { CallCorner } from './callView';

// The corner of the floating call window while one is on screen, published by CallLayer.
// A second floating window (a meeting seen from another module) reads it to sit elsewhere.
let activeCorner: CallCorner | null = null;
const listeners = new Set<() => void>();

export function setActiveCallWindowCorner(corner: CallCorner | null): void {
  if (corner === activeCorner) return;
  activeCorner = corner;
  for (const listener of [...listeners]) listener();
}

export function resetCallWindowCorner(): void {
  setActiveCallWindowCorner(null);
}

registerStoreReset(resetCallWindowCorner);

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): CallCorner | null {
  return activeCorner;
}

/** The floating call window's corner, or null while no floating call window is shown. */
export function useCallWindowCorner(): CallCorner | null {
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}

/**
 * `preferred` moved away from `callCorner` when both would share it. Wide screens flip
 * horizontally; narrow ones flip vertically, so two windows fit a phone width.
 */
export function avoidCallCorner(
  preferred: CallCorner,
  callCorner: CallCorner | null,
  narrow: boolean
): CallCorner {
  if (!callCorner || preferred !== callCorner) return preferred;
  const top = preferred[0] === 't';
  const left = preferred[1] === 'l';
  if (narrow) return `${top ? 'b' : 't'}${left ? 'l' : 'r'}` as CallCorner;
  return `${top ? 't' : 'b'}${left ? 'r' : 'l'}` as CallCorner;
}
