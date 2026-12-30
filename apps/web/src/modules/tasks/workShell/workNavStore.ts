import { useSyncExternalStore } from 'react';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { useAchilles } from '../../../store/AchillesContext';
import { registerStoreReset } from '../../../store/resetRegistry';
import type { TasksFilter } from '../../../store/types';
import type { WorkDestination } from '../workSurface';
import type { TeamPage } from '../workTeams/contract';
import { useWorkTeams } from '../workTeams/useWorkTeams';
import {
  buildWorkUrl,
  destinationToState,
  parseWorkLocation,
  type WorkNavState,
  type WorkView,
} from './nav';

interface Entry {
  scope: string;
  state: WorkNavState;
}

let current: Entry | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function subscribeWorkNav(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function snapshotWorkNav(): Entry | null {
  return current;
}

export function writeWorkNav(scope: string, state: WorkNavState): void {
  if (current && current.scope === scope && sameState(current.state, state)) return;
  current = { scope, state };
  emit();
}

export function resetWorkNav(): void {
  current = null;
  emit();
}

registerStoreReset(resetWorkNav);

function sameState(a: WorkNavState, b: WorkNavState): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Session/org/user scope: a reset, persona switch or organization switch starts Work clean. */
export function useWorkScope(): string {
  const app = useAchilles();
  const epoch = useSessionEpoch();
  return `${epoch}|${app.organization.id}|${app.currentUser.id}`;
}

export function defaultWorkState(taskScope: string, tasksFilter: TasksFilter, activeProjectId: string): WorkNavState {
  if (taskScope === 'triage') return { view: { kind: 'legacy', scope: 'triage' }, itemId: null };
  if (taskScope === 'reported') return { view: { kind: 'legacy', scope: 'reported' }, itemId: null };
  if (taskScope === 'project' && activeProjectId) {
    return { view: { kind: 'project', id: activeProjectId, tab: 'overview' }, itemId: null };
  }
  return { view: { kind: 'my', bucket: tasksFilter }, itemId: null };
}

function replaceLocation(url: string, push: boolean, state?: unknown) {
  if (typeof window === 'undefined') return;
  const next = `${url}`;
  const hasState = state !== undefined;
  if (`${window.location.pathname}${window.location.search}` === next && !hasState) return;
  try {
    if (push) window.history.pushState(hasState ? state : null, '', next);
    else {
      const prev = window.history.state as { workFocus?: string | null } | null;
      const fallback =
        prev && Object.prototype.hasOwnProperty.call(prev, 'workFocus')
          ? { workFocus: prev.workFocus }
          : null;
      window.history.replaceState(hasState ? state : fallback, '', next);
    }
  } catch {
    // A non-browser test environment can lack history; the state still updates in memory.
  }
}

export interface WorkOpenOptions {
  push?: boolean;
  /** Stamps the history entry so Back/Forward restores focus chosen together with navigation. */
  focus?: string | null;
}

export interface WorkNavigator {
  state: WorkNavState;
  stored: boolean;
  setState: (state: WorkNavState, options?: { url?: boolean; push?: boolean; teamPage?: TeamPage }) => void;
  open: (destination: WorkDestination, options?: WorkOpenOptions) => void;
  navigateView: (view: WorkView, options?: { push?: boolean; teamPage?: TeamPage }) => void;
  clearItem: (options?: { push?: boolean }) => void;
}

/** The one navigator shared by the Work shell, its sidebar and the top focus picker. */
export function useWorkNavigation(): WorkNavigator {
  const app = useAchilles();
  const teams = useWorkTeams();
  const scope = useWorkScope();
  const entry = useSyncExternalStore(subscribeWorkNav, snapshotWorkNav, snapshotWorkNav);
  const stored = !!entry && entry.scope === scope;
  const state = stored ? entry.state : defaultWorkState(app.taskScope, app.tasksFilter, app.activeProjectId);

  const setState: WorkNavigator['setState'] = (next, options = {}) => {
    writeWorkNav(scope, next);
    if (options.url === false) return;
    replaceLocation(buildWorkUrl(next, options.teamPage), options.push !== false);
  };

  const navigateView: WorkNavigator['navigateView'] = (view, options = {}) => {
    if (view.kind !== 'teams') teams.navigate(null);
    if (view.kind === 'my') {
      app.setTaskScope('my');
      app.setTasksFilter(view.bucket);
    } else if (view.kind === 'legacy' && view.scope === 'triage') {
      app.setTaskScope('triage');
    } else if (view.kind === 'legacy' && view.scope === 'reported') {
      app.setTaskScope('reported');
    }
    if (app.activeModule !== 'tasks') app.setActiveModule('tasks');
    const next: WorkNavState = { view, itemId: null };
    writeWorkNav(scope, next);
    replaceLocation(buildWorkUrl(next, options.teamPage ?? teams.page), options.push !== false);
  };

  const open: WorkNavigator['open'] = (destination, options) => {
    if (destination.kind === 'requests') {
      app.setActiveModule('approvals');
      return;
    }
    if (destination.kind === 'teams') {
      teams.navigate({ kind: 'roster', context: destination.context });
    } else if (destination.kind !== 'item') {
      teams.navigate(null);
    }
    if (app.activeModule !== 'tasks') app.setActiveModule('tasks');
    const next = destinationToState(state, destination);
    writeWorkNav(scope, next);
    if (destination.kind === 'item') {
      if (app.selectedTaskId !== destination.id) app.setSelectedTaskId(destination.id);
    } else if (app.selectedTaskId) {
      app.setSelectedTaskId(null);
    }
    const historyState = options && 'focus' in options ? { workFocus: options.focus ?? null } : undefined;
    replaceLocation(buildWorkUrl(next, teams.page), options?.push !== false, historyState);
  };

  const clearItem: WorkNavigator['clearItem'] = (options = {}) => {
    const next: WorkNavState = { ...state, itemId: null };
    writeWorkNav(scope, next);
    if (app.selectedTaskId) app.setSelectedTaskId(null);
    replaceLocation(buildWorkUrl(next, teams.page), options.push === true);
  };

  return { state, stored, setState, open, navigateView, clearItem };
}

/** Applies a parsed URL to the shell state, used on mount and for browser back/forward. */
export function stateFromLocation(fallback: WorkNavState): {
  state: WorkNavState;
  teamPage: TeamPage;
  hasLocation: boolean;
} {
  if (typeof window === 'undefined') return { state: fallback, teamPage: null, hasLocation: false };
  const parsed = parseWorkLocation(window.location.pathname, window.location.search);
  const hasLocation =
    parsed.explicitView || parsed.itemId !== null || parsed.teamPage !== null;
  if (!hasLocation) return { state: fallback, teamPage: null, hasLocation: false };
  return {
    state: {
      view: parsed.view ?? fallback.view,
      itemId: parsed.itemId,
    },
    teamPage: parsed.teamPage,
    hasLocation: true,
  };
}
