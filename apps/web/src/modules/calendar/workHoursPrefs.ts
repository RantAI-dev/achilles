import { create } from 'zustand';
import { registerStoreReset } from '../../store/resetRegistry';
import type { FoldEdge } from './hourScale';

/** One person's own working hours and which runs of off-hours they keep folded. */
export interface WorkHoursPrefs {
  /** Null follows the company schedule. */
  hours: { start: number; end: number } | null;
  folded: Record<FoldEdge, boolean>;
}

const STORAGE_KEY = 'achilles.calendarHours.v1';
const DEFAULT_PREFS: WorkHoursPrefs = { hours: null, folded: { early: true, late: true } };

function read(): Record<string, WorkHoursPrefs> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, WorkHoursPrefs>) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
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
  byUser: read(),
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

registerStoreReset(() => useWorkHoursStore.setState({ byUser: {}, fallback: DEFAULT_PREFS }));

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
