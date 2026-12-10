import { useEffect, useSyncExternalStore } from 'react';

/** What the person picked in the profile menu. 'system' follows the device and keeps following it. */
export type ThemePreference = 'light' | 'dark' | 'system';

const STORAGE_KEY = 'achilles:theme';
const QUERY = '(prefers-color-scheme: dark)';
const listeners = new Set<() => void>();

const isPreference = (v: unknown): v is ThemePreference => v === 'light' || v === 'dark' || v === 'system';

/** The saved choice; before anyone picks one, the older dark-mode flag decides between light and dark. */
export function readThemePreference(fallbackDark: boolean): ThemePreference {
  if (unsaved) return unsaved;
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (isPreference(saved)) return saved;
  } catch {
    // Storage can be blocked (private mode); the fallback still gives a sensible theme.
  }
  return fallbackDark ? 'dark' : 'light';
}

export function systemPrefersDark(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(QUERY).matches;
}

export function resolveDark(pref: ThemePreference, systemDark: boolean): boolean {
  return pref === 'system' ? systemDark : pref === 'dark';
}

// Holds a pick only when storage refused it, so the choice still applies for this visit.
let unsaved: ThemePreference | null = null;

export function setThemePreference(pref: ThemePreference): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, pref);
    unsaved = null;
  } catch {
    unsaved = pref;
  }
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** The current choice, shared by the profile menu and the provider. */
export function useThemePreference(fallbackDark: boolean): ThemePreference {
  return useSyncExternalStore(subscribe, () => readThemePreference(fallbackDark), () => 'light');
}

/**
 * Keeps darkMode and the `dark` class in step with the choice. Under 'system' it listens to the
 * device, so switching macOS or iOS to dark at sunset turns the app dark without a reload.
 */
export function useApplyTheme(darkMode: boolean, setDarkMode: (dark: boolean) => void): void {
  const pref = useThemePreference(darkMode);
  useEffect(() => {
    if (pref !== 'system' || typeof window.matchMedia !== 'function') {
      setDarkMode(resolveDark(pref, false));
      return;
    }
    const mq = window.matchMedia(QUERY);
    const sync = () => setDarkMode(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, [pref, setDarkMode]);
  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
  }, [darkMode]);
}
