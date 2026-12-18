import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { useAchilles } from '../../../store/AchillesContext';
import type { Participation, WorkTeams } from './contract';
import { sessionStore, subscribeReset } from './teamStore';
import { workModel, type Directory } from './workModel';

// Explicit demo links only. A project's directory owner never implies participation.
function demoLinks(app: Directory): Participation[] {
  const engineering = app.teams.find((t) => t.id === 'abba459e-8f2d-5ac3-900c-5b961a21b6ff');
  if (!engineering || !app.users.some((u) => u.id === engineering.leadId)) return [];
  const links: Participation[] = [];
  for (const [projectId, responsibility, role] of [
    ['cd2950df-214e-5dc4-9888-99cb2f27d926', 'Release readiness', 'Engineering PIC'],
    ['65ef2363-8c21-50e8-915d-a24e02fc13d6', 'Implementation review', 'Reviewer'],
  ]) {
    if (!app.projects.some((p) => p.id === projectId)) continue;
    links.push({
      context: `project:${projectId}`, teamId: engineering.id, responsibility,
      contactId: engineering.leadId, roles: { [engineering.leadId]: role },
    });
  }
  return links;
}

export function useWorkTeams(): WorkTeams {
  const app = useAchilles();
  const access = useAccess();
  const epoch = useSessionEpoch();
  const enabled = access.route('tasks') === 'demo' && access.canAccess('contacts') &&
    app.currentUser.orgRole !== 'guest';
  const scope = JSON.stringify([epoch, app.organization.id, app.currentUser.id, enabled]);
  // The reset action has provider lifetime, including in a shell without a RuntimeProvider.
  const getStore = () => sessionStore(app.resetDemoData, scope,
    () => enabled && app.isDemoMode ? demoLinks(app) : []);
  const store = useSyncExternalStore(subscribeReset, getStore, getStore);
  const state = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const live = useRef<{ app: Directory; store: typeof store } | null>(null);
  useLayoutEffect(() => {
    live.current = { app, store };
    return () => { live.current = null; };
  }, [app, store]);
  useLayoutEffect(() => {
    if (app.activeProjectScope && state.productFocus && store.snapshot() === state)
      store.patch({ productFocus: null });
  }, [app.activeProjectScope, state, store]);
  return workModel(app, enabled, store, state, () =>
    live.current?.app === app && live.current.store === store && store === getStore());
}
