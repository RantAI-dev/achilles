import { useEffect, useState } from 'react';
import type { ModuleId } from '../../types/achilles';

/** One user's rail: the order of their apps and which ones are hidden. Home and Admin are fixed. */
export interface RailPrefs {
  order: ModuleId[];
  hidden: ModuleId[];
}

const storageKey = (userId: string) => `achilles.rail.v1.${userId}`;

function readPrefs(userId: string): RailPrefs | null {
  try {
    const raw = window.localStorage.getItem(storageKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RailPrefs>;
    if (!Array.isArray(parsed.order) || !Array.isArray(parsed.hidden)) return null;
    return { order: parsed.order, hidden: parsed.hidden };
  } catch {
    return null;
  }
}

function writePrefs(userId: string, prefs: RailPrefs | null) {
  try {
    if (prefs) window.localStorage.setItem(storageKey(userId), JSON.stringify(prefs));
    else window.localStorage.removeItem(storageKey(userId));
  } catch {
    // Private windows can refuse storage; the arrangement then lasts for this session only.
  }
}

const isFixed = (id: ModuleId) => id === 'home' || id === 'admin';

/**
 * Applies saved prefs to the apps this user can open. Apps the prefs do not know yet (newly granted
 * or newly built) join at the end, shown, so nothing new is lost.
 */
export function arrangeRail(available: ModuleId[], prefs: RailPrefs | null) {
  const apps: ModuleId[] = available.filter((id) => !isFixed(id));
  if (!prefs) return { order: apps, hidden: new Set<ModuleId>() };
  const known = prefs.order.filter((id, i) => apps.includes(id) && prefs.order.indexOf(id) === i);
  const order = [...known, ...apps.filter((id) => !known.includes(id))];
  return { order, hidden: new Set(prefs.hidden.filter((id) => apps.includes(id))) };
}

/** Puts a new order of the shown apps back into the full order, leaving hidden apps in their slots. */
export function mergeShownOrder(order: ModuleId[], hidden: Set<ModuleId>, nextShown: ModuleId[]): ModuleId[] {
  let i = 0;
  return order.map((id) => (hidden.has(id) ? id : nextShown[i++] ?? id));
}

export function useRailPrefs(userId: string, available: ModuleId[]) {
  const [prefs, setPrefs] = useState<RailPrefs | null>(() => readPrefs(userId));
  useEffect(() => setPrefs(readPrefs(userId)), [userId]);

  const { order, hidden } = arrangeRail(available, prefs);
  const save = (next: RailPrefs | null) => {
    setPrefs(next);
    writePrefs(userId, next);
  };

  return {
    order,
    hidden,
    shown: order.filter((id) => !hidden.has(id)),
    customized: prefs !== null,
    setOrder: (next: ModuleId[]) => save({ order: next, hidden: [...hidden] }),
    setShown: (id: ModuleId, show: boolean) =>
      save({ order, hidden: show ? [...hidden].filter((h) => h !== id) : [...hidden, id] }),
    reset: () => save(null),
  };
}

/** Moves one shown app by `delta` places; null when it is not shown or already at that end. */
export function moveShownApp(shown: ModuleId[], id: ModuleId, delta: number): ModuleId[] | null {
  const from = shown.indexOf(id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= shown.length) return null;
  const next = [...shown];
  next.splice(from, 1);
  next.splice(to, 0, id);
  return next;
}

/**
 * Where to go when the open app is hidden from the rail: Home, else the first other module the
 * user can open (shown apps first, so the landing page has a rail item).
 */
export function moduleAfterHiding(hiddenId: ModuleId, available: ModuleId[], shown: ModuleId[]): ModuleId | null {
  if (hiddenId !== 'home' && available.includes('home')) return 'home';
  const others = available.filter((id) => id !== hiddenId);
  return shown.find((id) => id !== hiddenId && others.includes(id)) ?? others[0] ?? null;
}
