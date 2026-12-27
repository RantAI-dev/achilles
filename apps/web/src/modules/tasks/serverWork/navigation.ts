import { useSyncExternalStore } from 'react';
import { canViewProject } from '../../../lib/permissions';
import { useAchilles } from '../../../store/AchillesContext';
import { registerStoreReset } from '../../../store/resetRegistry';
import { createFallbackQueryClient, useFeatureQueryClient } from '../../../api/queries/queryClients';
import { useWorkScope, snapshotWorkNav, subscribeWorkNav, writeWorkNav } from '../workShell/workNavStore';
import { buildWorkUrl, destinationToState, parseWorkLocation, type WorkNavState } from '../workShell/nav';
import type { ContextKey } from '../workTeams/contract';
import type { ServerDestination } from './contract';

const fallback = createFallbackQueryClient('work');
export function useWorkQueryClient() {
  return useFeatureQueryClient(fallback);
}

let focus: { scope: string; key: ContextKey } | null = null;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function updateFocus(next: typeof focus) {
  focus = next;
  listeners.forEach(listener => listener());
}
registerStoreReset(() => updateFocus(null));

export function serverLocation(path: string, search: string): WorkNavState {
  const parsed = parseWorkLocation(path, search);
  return { view: parsed.view ?? { kind: 'my', bucket: 'today' }, itemId: parsed.itemId, teamPage: parsed.teamPage };
}

export function useServerNavigation() {
  const app = useAchilles();
  const scope = useWorkScope();
  const entry = useSyncExternalStore(subscribeWorkNav, snapshotWorkNav, snapshotWorkNav);
  const state = entry?.scope === scope ? entry.state : serverLocation(window.location.pathname, window.location.search);
  const current = useSyncExternalStore(subscribe, () => focus);
  const focusKey = current?.scope === scope ? current.key : null;
  const projectId = focusKey?.startsWith('project:') ? focusKey.slice(8) : undefined;
  const productId = focusKey?.startsWith('product:') ? focusKey.slice(8) : undefined;

  function setFocus(key: ContextKey | null) {
    const nextProjectId = key?.startsWith('project:') ? key.slice(8) : null;
    const nextScope =
      nextProjectId &&
      app.projects.some(
        (project) =>
          project.id === nextProjectId &&
          project.status !== 'archived' &&
          canViewProject(app.currentUser, project, app.teams),
      )
        ? nextProjectId
        : null;
    if (nextScope !== app.activeProjectScope) {
      app.setActiveProjectScope(nextScope);
    }
    updateFocus(key ? { scope, key } : null);
  }

  function navigate(next: WorkNavState) {
    const url = buildWorkUrl(next, next.teamPage);
    if (app.activeModule !== 'tasks') app.setActiveModule('tasks');
    writeWorkNav(scope, next);
    if (window.location.pathname + window.location.search !== url) window.history.pushState(null, '', url);
  }

  function open(destination: ServerDestination) {
    switch (destination.kind) {
      case 'requests': return app.setActiveModule('approvals');
      case 'team': return navigate({ view: { kind: 'teams' }, itemId: null,
        teamPage: { kind: 'team', teamId: destination.id, openOnly: destination.openOnly, tab: destination.tab ?? 'work' } });
      case 'directory': return navigate({ view: { kind: 'teams' }, itemId: null });
      case 'my': return navigate({ view: { kind: 'my', bucket: 'all' }, itemId: null });
      default: return navigate(destinationToState(state, destination));
    }
  }

  return { scope, state, open, navigate, focusKey, projectId, productId, setFocus };
}
