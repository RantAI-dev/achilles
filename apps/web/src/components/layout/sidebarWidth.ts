import { useSyncExternalStore } from 'react';

/** Narrowest and widest the module menu can be dragged to. */
export const SIDEBAR_MIN = 208;
export const SIDEBAR_MAX = 420;
// Within this distance of a snap point the edge jumps onto it, so a few tidy widths are easy to hit.
const SNAP_RADIUS = 12;
// Dragged this far under the minimum, the menu folds away on release (the closed state is a snap point too).
export const SIDEBAR_COLLAPSE_AT = SIDEBAR_MIN - 64;

/** One width for every module, so the page edge does not jump when switching apps (owner, 2026-12-09). */
export const SIDEBAR_DEFAULT = 256;

/** The default, a roomier width and a wide one. */
const SNAP_POINTS = [SIDEBAR_DEFAULT, 320, 384];

const STORAGE_KEY = 'achilles.sidebarWidth';
const clamp = (w: number) => Math.round(Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, w)));

/** Clamps a dragged width and pulls it onto the nearest snap point when close enough. */
export function snapSidebarWidth(raw: number): number {
  const w = clamp(raw);
  const near = SNAP_POINTS.find((p) => Math.abs(p - w) <= SNAP_RADIUS);
  return near ?? w;
}

/** How far one arrow key press moves the edge. */
export const SIDEBAR_KEY_STEP = 16;

/**
 * The width after one arrow key press (`dir` 1 widens, -1 narrows). It snaps like a drag but steps
 * past a snap point instead of sticking to it, and never leaves the allowed range.
 */
export function stepSidebarWidth(width: number, dir: 1 | -1): number {
  const raw = width + dir * SIDEBAR_KEY_STEP;
  const next = snapSidebarWidth(raw);
  return next === width ? clamp(raw) : next;
}

export const isSidebarSnapPoint = (w: number) => SNAP_POINTS.includes(w);

interface State {
  /** Null until the stored width is first read. */
  width: number | null;
  /** True while the edge is held and moved: the width follows the pointer with no easing. */
  resizing: boolean;
  /** True while a drag sits past the collapse point: the menu previews its closed state. */
  collapsing: boolean;
}

let state: State = { width: null, resizing: false, collapsing: false };
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

function readStored(): number {
  try {
    const n = Number(window.localStorage.getItem(STORAGE_KEY) ?? NaN);
    return Number.isFinite(n) && n > 0 ? clamp(n) : SIDEBAR_DEFAULT;
  } catch {
    return SIDEBAR_DEFAULT;
  }
}

export function getSidebarWidth(): number {
  if (state.width === null) state = { ...state, width: readStored() };
  return state.width as number;
}

/** Sets the width; `persist` writes it for next time (on release, not on every pointer move). */
export function setSidebarWidth(width: number, persist = false) {
  state = { ...state, width };
  if (persist) {
    try {
      window.localStorage.setItem(STORAGE_KEY, String(width));
    } catch {
      // Private windows can refuse storage; the width then lasts for this session only.
    }
  }
  emit();
}

export function setSidebarDrag(resizing: boolean, collapsing: boolean) {
  if (state.resizing === resizing && state.collapsing === collapsing) return;
  state = { ...state, resizing, collapsing };
  emit();
}

export function useSidebarWidth() {
  const width = useSyncExternalStore(subscribe, getSidebarWidth);
  const resizing = useSyncExternalStore(subscribe, () => state.resizing);
  const collapsing = useSyncExternalStore(subscribe, () => state.collapsing);
  return { width, resizing, collapsing };
}
