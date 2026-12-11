import type { ModuleId } from '../../../types/achilles';
import { arrangeRail, keepUnlisted, type BarItem, type RailPrefs, useSavedPrefs } from '../railPrefs';

export const BAR_SIZES = [3, 4, 5] as const;
/** Five entries before More: Home, three apps and Search, the bar every user starts with. */
export const DEFAULT_BAR_SIZE = 5;

/** How many shown entries come before Home, Search and Admin when the user has not moved them. */
const DEFAULT_SLOT: Partial<Record<BarItem, number>> = { home: 0, search: 4, admin: Infinity };

export interface PhoneBar {
  order: BarItem[];
  hidden: Set<BarItem>;
  barSize: number;
}

/** The index right after the first `count` shown entries. */
function afterShown(order: BarItem[], hidden: Set<BarItem>, count: number): number {
  let seen = 0;
  for (let i = 0; i < order.length; i++) {
    if (seen === count) return i;
    if (!hidden.has(order[i])) seen++;
  }
  return order.length;
}

/**
 * The phone bar's full list: the user's apps in rail order, with Home, Search and Admin placed where
 * the user put them (or in their default slots), and the hidden ones marked.
 */
export function arrangePhoneBar(available: ModuleId[], canSearch: boolean, prefs: RailPrefs | null): PhoneBar {
  const apps = arrangeRail(available, prefs);
  const extras: BarItem[] = [
    ...(available.includes('home') ? (['home'] as const) : []),
    ...(canSearch ? (['search'] as const) : []),
    ...(available.includes('admin') ? (['admin'] as const) : []),
  ];
  const present = new Set<BarItem>([...apps.order, ...extras]);
  const saved = prefs?.order.filter((id, i, all) => present.has(id) && all.indexOf(id) === i) ?? [];
  const hidden = new Set<BarItem>([...apps.hidden, ...(prefs?.hidden.filter((id) => extras.includes(id)) ?? [])]);
  const order: BarItem[] = [...apps.order];
  const placed = extras.filter((id) => saved.includes(id)).sort((a, b) => saved.indexOf(a) - saved.indexOf(b));
  for (const id of placed) order.splice(Math.min(saved.indexOf(id), order.length), 0, id);
  for (const id of extras.filter((e) => !saved.includes(e))) order.splice(afterShown(order, hidden, DEFAULT_SLOT[id] ?? Infinity), 0, id);
  // Hiding on the rail or losing access can take away the last shown entry, and a bar needs one.
  if (order.length > 0 && order.every((id) => hidden.has(id))) {
    hidden.delete(order.includes('home') ? 'home' : (order.find((id) => id !== 'search') ?? 'search'));
  }
  const size = prefs?.barSize;
  return { order, hidden, barSize: size && (BAR_SIZES as readonly number[]).includes(size) ? size : DEFAULT_BAR_SIZE };
}

/** The phone bar for one user, with the setters the Bottom bar page uses. */
export function usePhoneBar(userId: string, available: ModuleId[], canSearch: boolean) {
  const [prefs, save] = useSavedPrefs(userId);
  const bar = arrangePhoneBar(available, canSearch, prefs);
  const shown = bar.order.filter((id) => !bar.hidden.has(id));
  const defaults = arrangePhoneBar(available, canSearch, null);

  return {
    ...bar,
    shown,
    tabs: shown.slice(0, bar.barSize),
    /** Entries past the bar; More exists only when there are some. */
    overflow: shown.slice(bar.barSize),
    customized: bar.hidden.size > 0 || bar.barSize !== defaults.barSize || bar.order.some((id, i) => id !== defaults.order[i]),
    setOrder: (order: BarItem[]) => save(keepUnlisted(prefs, order, bar.hidden)),
    /** Hiding the last shown entry is refused, so the bar is never empty. */
    setShown: (id: BarItem, show: boolean) => {
      if (!show && shown.length <= 1) return;
      const hidden = new Set(bar.hidden);
      if (show) hidden.delete(id);
      else hidden.add(id);
      save(keepUnlisted(prefs, bar.order, hidden));
    },
    /** Saves no order the user did not choose, so an app added later still gets its default place. */
    setBarSize: (barSize: number) => save({ order: prefs?.order ?? [], hidden: prefs?.hidden ?? [], barSize }),
    reset: () => save(null),
  };
}
