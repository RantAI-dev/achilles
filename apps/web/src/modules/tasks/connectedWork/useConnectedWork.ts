import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { useAchilles } from '../../../store/AchillesContext';
import {
  addItemLink,
  connectedWorkSessionStore,
  deleteDashboardView,
  linkContextDoc,
  removeItemLink,
  saveDashboardView,
  saveTimeBlock,
  setCalendarSubscription,
  subscribeConnectedWorkReset,
  toggleContextDocPin,
  unlinkContextDoc,
  type ConnectedWorkStore,
} from './connectedWorkStore';
import type {
  CalendarSourceKind,
  ConnectedWorkState,
  DashboardGroupBy,
  DashboardScope,
  ResourceRef,
  WorkTimeBlock,
} from './types';

export interface ConnectedWorkActions {
  addItemLink: (itemId: string, source: ResourceRef) => string | null;
  removeItemLink: (linkId: string) => string | null;
  linkContextDoc: (context: string, assetId: string) => string | null;
  unlinkContextDoc: (linkId: string) => string | null;
  toggleContextDocPin: (linkId: string) => string | null;
  setCalendarSubscription: (kind: CalendarSourceKind, id: string, enabled: boolean) => string | null;
  saveTimeBlock: (input: Omit<WorkTimeBlock, 'id' | 'createdAt'>) => string | null;
  saveDashboardView: (input: {
    id?: string;
    context: string;
    name: string;
    scope: DashboardScope;
    groupBy: DashboardGroupBy;
  }) => string | null;
  deleteDashboardView: (viewId: string) => string | null;
}

export interface ConnectedWorkController {
  state: ConnectedWorkState;
  actions: ConnectedWorkActions;
}

/**
 * Scoped connected-Work state for the active user and organization. The scope includes the session
 * epoch, so a persona switch or demo reset starts clean and old closures are refused.
 */
export function useConnectedWork(): ConnectedWorkController {
  const app = useAchilles();
  const epoch = useSessionEpoch();
  const scope = JSON.stringify([epoch, app.organization.id, app.currentUser.id]);
  const getStore = () => connectedWorkSessionStore(app.resetDemoData, scope);
  const store = useSyncExternalStore(subscribeConnectedWorkReset, getStore, getStore);
  const state = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const live = useRef<{ store: ConnectedWorkStore; scope: string } | null>(null);

  useLayoutEffect(() => {
    live.current = { store, scope };
    return () => {
      live.current = null;
    };
  }, [store, scope]);

  const apply = (
    operation: (current: ConnectedWorkState) => ReturnType<typeof addItemLink>,
    currentCheck = true
  ): { error: string | null; id?: string } => {
    const active = live.current;
    const fresh = getStore();
    if (
      currentCheck &&
      (!active || active.store !== store || active.scope !== scope || store !== fresh)
    ) {
      return { error: 'This view has changed. Reopen it and try again.' };
    }
    const result = operation(store.snapshot());
    if (!result.ok) return { error: result.error };
    store.patch(result.state);
    return { error: null, id: result.id };
  };

  const actions: ConnectedWorkActions = {
    addItemLink: (itemId, source) =>
      apply((s) => addItemLink(s, itemId, source, 'reference', app.currentUser.name)).error,
    removeItemLink: (linkId) => apply((s) => removeItemLink(s, linkId)).error,
    linkContextDoc: (context, assetId) =>
      apply((s) => linkContextDoc(s, context, assetId)).error,
    unlinkContextDoc: (linkId) => apply((s) => unlinkContextDoc(s, linkId)).error,
    toggleContextDocPin: (linkId) => apply((s) => toggleContextDocPin(s, linkId)).error,
    setCalendarSubscription: (kind, id, enabled) =>
      apply((s) => setCalendarSubscription(s, kind, id, enabled)).error,
    saveTimeBlock: (input) => apply((s) => saveTimeBlock(s, input)).error,
    saveDashboardView: (input) => apply((s) => saveDashboardView(s, input)).error,
    deleteDashboardView: (viewId) => apply((s) => deleteDashboardView(s, viewId)).error,
  };

  return { state, actions };
}
