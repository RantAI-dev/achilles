import { useSyncExternalStore } from 'react';
import type { ModuleId } from '../../types/achilles';

/**
 * One user's arrangement, shared by the desktop rail and the phone bar. The desktop rail keeps Home
 * and Admin fixed, so it reads only the apps; the phone bar also places Home and Admin, and keeps
 * how many entries fit before More.
 */
export interface RailPrefs {
  order: ModuleId[];
  hidden: ModuleId[];
  barSize?: number;
}

const storageKey = (userId: string) => `achilles.rail.v1.${userId}`;

/** Search was an entry of the phone bar once, so older arrangements may still list it. */
const withoutSearch = (ids: string[]) => ids.filter((id) => id !== 'search') as ModuleId[];

function readPrefs(userId: string): RailPrefs | null {
  try {
    const raw = window.localStorage.getItem(storageKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RailPrefs>;
    if (!Array.isArray(parsed.order) || !Array.isArray(parsed.hidden)) return null;
    return { order: withoutSearch(parsed.order), hidden: withoutSearch(parsed.hidden), barSize: parsed.barSize };
  } catch {
    return null;
  }
}

// The rail and the phone bar read one store, so a change in either shows in the other at once.
const listeners = new Set<() => void>();
const memory = new Map<string, RailPrefs | null>();
const snapshots = new Map<string, { raw: string | null; prefs: RailPrefs | null }>();

function rawPrefs(userId: string): string | null {
  try {
    return window.localStorage.getItem(storageKey(userId));
  } catch {
    return null;
  }
}

function snapshot(userId: string): RailPrefs | null {
  if (memory.has(userId)) return memory.get(userId) ?? null;
  const raw = rawPrefs(userId);
  const last = snapshots.get(userId);
  if (last && last.raw === raw) return last.prefs;
  const prefs = readPrefs(userId);
  snapshots.set(userId, { raw, prefs });
  return prefs;
}

function writePrefs(userId: string, prefs: RailPrefs | null) {
  try {
    if (prefs) window.localStorage.setItem(storageKey(userId), JSON.stringify(prefs));
    else window.localStorage.removeItem(storageKey(userId));
    memory.delete(userId);
  } catch {
    // Private windows can refuse storage; the arrangement then lasts for this session only.
    memory.set(userId, prefs);
  }
  listeners.forEach((l) => l());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  // Another tab of the same user saves through storage.
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
};

/** The saved arrangement for one user, or null for the default; re-renders when anything saves. */
export function useSavedPrefs(userId: string) {
  const prefs = useSyncExternalStore(subscribe, () => snapshot(userId));
  return [prefs, (next: RailPrefs | null) => writePrefs(userId, next)] as const;
}

const isApp = (apps: ModuleId[]) => (id: ModuleId) => apps.includes(id);

const isFixed = (id: ModuleId) => id === 'home' || id === 'admin';

/**
 * Applies saved prefs to the apps this user can open. Apps the prefs do not know yet (newly granted
 * or newly built) join at the end, shown, so nothing new is lost.
 */
export function arrangeRail(available: ModuleId[], prefs: RailPrefs | null) {
  const apps: ModuleId[] = available.filter((id) => !isFixed(id));
  if (!prefs) return { order: apps, hidden: new Set<ModuleId>() };
  const known = prefs.order.filter(isApp(apps)).filter((id, i, all) => all.indexOf(id) === i);
  const order = [...known, ...apps.filter((id) => !known.includes(id))];
  return { order, hidden: new Set(prefs.hidden.filter(isApp(apps))) };
}

/**
 * Saves a new order and hidden set while keeping the saved entries that order does not list: on the
 * rail, where Home and Admin sit on the phone bar; on both, apps the user cannot open right
 * now. The bar size stays too.
 */
export function keepUnlisted(prev: RailPrefs | null, order: ModuleId[], hidden: Set<ModuleId>): RailPrefs {
  const next: ModuleId[] = [...order];
  const hiddenNext: ModuleId[] = [...hidden];
  if (prev) {
    const unlisted = (id: ModuleId) => !order.includes(id);
    prev.order.forEach((id, i) => {
      if (unlisted(id)) next.splice(Math.min(i, next.length), 0, id);
    });
    hiddenNext.push(...prev.hidden.filter(unlisted));
  }
  return { order: next, hidden: hiddenNext, ...(prev?.barSize ? { barSize: prev.barSize } : {}) };
}

/** The rail's defaults again, keeping the phone's own choices; null when the phone has none. */
export function resetRail(prev: RailPrefs | null, apps: ModuleId[]): RailPrefs | null {
  if (!prev) return null;
  const hidden = prev.hidden.filter(isFixed);
  const placed = prev.order.some(isFixed);
  if (!placed && hidden.length === 0 && !prev.barSize) return null;
  const order: ModuleId[] = placed ? [...apps] : [];
  prev.order.forEach((id, i) => {
    if (isFixed(id)) order.splice(Math.min(i, order.length), 0, id);
  });
  return { order, hidden, ...(prev.barSize ? { barSize: prev.barSize } : {}) };
}

/** Puts a new order of the shown apps back into the full order, leaving hidden apps in their slots. */
export function mergeShownOrder(order: ModuleId[], hidden: Set<ModuleId>, nextShown: ModuleId[]): ModuleId[] {
  let i = 0;
  return order.map((id) => (hidden.has(id) ? id : nextShown[i++] ?? id));
}

export function useRailPrefs(userId: string, available: ModuleId[]) {
  const [prefs, save] = useSavedPrefs(userId);
  const { order, hidden } = arrangeRail(available, prefs);
  const defaults = arrangeRail(available, null).order;

  return {
    order,
    hidden,
    shown: order.filter((id) => !hidden.has(id)),
    // Not `prefs !== null`: the phone's own choices are saved there too.
    customized: hidden.size > 0 || order.some((id, i) => id !== defaults[i]),
    setOrder: (next: ModuleId[]) => save(keepUnlisted(prefs, next, hidden)),
    setShown: (id: ModuleId, show: boolean) =>
      save(keepUnlisted(prefs, order, new Set(show ? [...hidden].filter((h) => h !== id) : [...hidden, id]))),
    reset: () => save(resetRail(prefs, defaults)),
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
