import { create } from 'zustand';
import { registerStoreReset } from '../../store/resetRegistry';
import type { FoldEdge } from './hourScale';

/** One person's own working hours and which runs of off-hours they keep folded. */
export interface WorkHoursPrefs {
  /** Null follows the company schedule. */
  hours: { start: number; end: number } | null;
  folded: Record<FoldEdge, boolean>;
}

export const STORAGE_KEY = 'achilles.calendarHours.v1';
const DEFAULT_PREFS: WorkHoursPrefs = { hours: null, folded: { early: true, late: true } };

const isHour = (h: unknown): h is number => typeof h === 'number' && Number.isFinite(h) && h >= 0 && h <= 24;

/** One stored entry, or null when it is not one this version wrote (it then follows the defaults). */
function validPrefs(value: unknown): WorkHoursPrefs | null {
  if (!value || typeof value !== 'object') return null;
  const { hours, folded } = value as Partial<WorkHoursPrefs>;
  if (!folded || typeof folded.early !== 'boolean' || typeof folded.late !== 'boolean') return null;
  if (hours !== null && !(hours && isHour(hours.start) && isHour(hours.end) && hours.start < hours.end)) return null;
  return { hours: hours ?? null, folded: { early: folded.early, late: folded.late } };
}

/** Everyone's saved choices on this browser, keeping only entries that are well formed. */
export function readStoredPrefs(): Record<string, WorkHoursPrefs> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, WorkHoursPrefs> = {};
    for (const [id, value] of Object.entries(parsed)) {
      const prefs = validPrefs(value);
      if (prefs) out[id] = prefs;
    }
    return out;
  } catch {
    return {};
  }
}

interface Store {
  byUser: Record<string, WorkHoursPrefs>;
  /** Prefs for a person who has not changed anything yet. */
  fallback: WorkHoursPrefs;
  update: (userId: string, patch: (prev: WorkHoursPrefs) => WorkHoursPrefs) => void;
}

export const useWorkHoursStore = create<Store>()((set) => ({
  byUser: readStoredPrefs(),
  fallback: DEFAULT_PREFS,
  update: (userId, patch) =>
    set((s) => {
      const byUser = { ...s.byUser, [userId]: patch(s.byUser[userId] ?? s.fallback) };
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(byUser));
      } catch {
        // Private mode or a full quota: the choice still holds for this session.
      }
      return { byUser };
    }),
}));

// A persona switch, logout or 401 resets the stores. The saved choices belong to each person on this
// browser, so they are read back from storage instead of being dropped (and later overwritten).
registerStoreReset(() => useWorkHoursStore.setState({ byUser: readStoredPrefs(), fallback: DEFAULT_PREFS }));

/** The caller's working-hours preferences, and the setters the sidebar and the grid use. */
export function useWorkHoursPrefs(userId: string) {
  const prefs = useWorkHoursStore((s) => s.byUser[userId] ?? s.fallback);
  const update = useWorkHoursStore((s) => s.update);
  return {
    prefs,
    setHours: (hours: WorkHoursPrefs['hours']) => update(userId, (p) => ({ ...p, hours })),
    toggleFold: (edge: FoldEdge) =>
      update(userId, (p) => ({ ...p, folded: { ...p.folded, [edge]: !p.folded[edge] } })),
  };
}
