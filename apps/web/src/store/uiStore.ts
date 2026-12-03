import { create } from 'zustand';
import { parseAppRoute, type ParsedAppRoute } from '../lib/routing';
import type { AppMode, ModuleId } from '../types/achilles';
import { registerStoreReset } from './resetRegistry';
import type { DocsTab } from './types';

export type StateUpdater<T> = T | ((prev: T) => T);

export interface UiState {
  darkMode: boolean;
  appMode: AppMode;
  docsTab: DocsTab;
  docsScrollQuery: string | null;
  activeModule: ModuleId;
  navExpanded: boolean;
  sidebarOpen: boolean;
  copilotOpen: boolean;
  searchOpen: boolean;
  setDarkMode: (value: StateUpdater<boolean>) => void;
  setAppMode: (value: StateUpdater<AppMode>) => void;
  setDocsTab: (value: StateUpdater<DocsTab>) => void;
  setDocsScrollQuery: (value: StateUpdater<string | null>) => void;
  setActiveModule: (value: StateUpdater<ModuleId>) => void;
  setNavExpanded: (value: StateUpdater<boolean>) => void;
  setSidebarOpen: (value: StateUpdater<boolean>) => void;
  setCopilotOpen: (value: StateUpdater<boolean>) => void;
  setSearchOpen: (value: StateUpdater<boolean>) => void;
}

type UiDataKeys =
  | 'darkMode'
  | 'appMode'
  | 'docsTab'
  | 'docsScrollQuery'
  | 'activeModule'
  | 'navExpanded'
  | 'sidebarOpen'
  | 'copilotOpen'
  | 'searchOpen';

function readRouteFromLocation(): ParsedAppRoute {
  const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';
  return parseAppRoute(pathname);
}

function resolveUpdate<T>(next: StateUpdater<T>, prev: T): T {
  return typeof next === 'function' ? (next as (prev: T) => T)(prev) : next;
}

function defaultShellFields(route: ParsedAppRoute) {
  return {
    appMode: route.appMode,
    docsTab: route.docsTab,
    docsScrollQuery: null,
    activeModule: route.activeModule,
    navExpanded: true,
    sidebarOpen: true,
    copilotOpen: false,
    searchOpen: false,
  };
}

export const useUiStore = create<UiState>()((set) => {
  const makeSetter =
    <K extends UiDataKeys>(key: K) =>
    (value: StateUpdater<UiState[K]>) =>
      set((state) => ({ [key]: resolveUpdate(value, state[key]) }) as Pick<UiState, K>);

  return {
    darkMode: false,
    ...defaultShellFields(readRouteFromLocation()),
    setDarkMode: makeSetter('darkMode'),
    setAppMode: makeSetter('appMode'),
    setDocsTab: makeSetter('docsTab'),
    setDocsScrollQuery: makeSetter('docsScrollQuery'),
    setActiveModule: makeSetter('activeModule'),
    setNavExpanded: makeSetter('navExpanded'),
    setSidebarOpen: makeSetter('sidebarOpen'),
    setCopilotOpen: makeSetter('copilotOpen'),
    setSearchOpen: makeSetter('searchOpen'),
  };
});

/** Initialise the UI store synchronously from provider preferences and current URL. */
export function initUiStore({
  darkMode,
  canAccessAdmin,
}: {
  darkMode: boolean;
  canAccessAdmin: boolean;
}): void {
  const route = readRouteFromLocation();
  const activeModule: ModuleId =
    route.activeModule === 'admin' && !canAccessAdmin ? 'home' : route.activeModule;
  useUiStore.setState({
    ...defaultShellFields({ ...route, activeModule }),
    darkMode,
  });
}

// Keep darkMode across persona switches and resets; re-derive the route from the URL.
registerStoreReset(() => {
  useUiStore.setState(defaultShellFields(readRouteFromLocation()));
});
