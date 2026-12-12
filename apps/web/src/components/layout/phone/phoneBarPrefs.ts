import type { ModuleId } from '../../../types/achilles';
import { arrangeRail, type BarItem, type RailPrefs, useSavedPrefs } from '../railPrefs';

export const BAR_SIZES = [3, 4, 5] as const;
/** Five entries before More: Home, three apps and Search, the bar every user starts with. */
export const DEFAULT_BAR_SIZE = 5;

/** Where Home, Search and Admin sit when the user has not moved them. */
const DEFAULT_SLOT: Partial<Record<BarItem, number>> = { home: 0, search: 4, admin: Infinity };

export interface PhoneBar {
  order: BarItem[];
  hidden: Set<BarItem>;
  barSize: number;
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
  const slots = extras
    .map((id) => ({ id, at: saved.includes(id) ? saved.indexOf(id) : (DEFAULT_SLOT[id] ?? Infinity) }))
    .sort((a, b) => a.at - b.at);
  const order: BarItem[] = [...apps.order];
  for (const { id, at } of slots) order.splice(Math.min(at, order.length), 0, id);
  const hidden = new Set<BarItem>([...apps.hidden, ...(prefs?.hidden.filter((id) => extras.includes(id)) ?? [])]);
  const size = prefs?.barSize;
  return { order, hidden, barSize: size && (BAR_SIZES as readonly number[]).includes(size) ? size : DEFAULT_BAR_SIZE };
}

/** The phone bar for one user, with the setters the Bottom bar page uses. */
export function usePhoneBar(userId: string, available: ModuleId[], canSearch: boolean) {
  const [prefs, save] = useSavedPrefs(userId);
  const bar = arrangePhoneBar(available, canSearch, prefs);
  const shown = bar.order.filter((id) => !bar.hidden.has(id));
  const write = (next: Partial<PhoneBar>) => {
    const merged = { ...bar, ...next };
    save({ order: merged.order, hidden: [...merged.hidden], barSize: merged.barSize });
  };

  return {
    ...bar,
    shown,
    tabs: shown.slice(0, bar.barSize),
    /** Entries past the bar; More exists only when there are some. */
    overflow: shown.slice(bar.barSize),
    customized: prefs !== null,
    setOrder: (order: BarItem[]) => write({ order }),
    /** Hiding the last shown entry is refused, so the bar is never empty. */
    setShown: (id: BarItem, show: boolean) => {
      if (!show && shown.length <= 1) return;
      const hidden = new Set(bar.hidden);
      if (show) hidden.delete(id);
      else hidden.add(id);
      write({ hidden });
    },
    setBarSize: (barSize: number) => write({ barSize }),
    reset: () => save(null),
  };
}
