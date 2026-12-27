import { registerStoreReset } from '../../../store/resetRegistry';
import { createUniqueId } from '../../../store/helpers';
import type {
  CalendarSourceKind,
  ConnectedWorkState,
  ContextDocLink,
  DashboardGroupBy,
  DashboardScope,
  ItemResourceLink,
  OpResult,
  ResourceRef,
  WorkDashboardView,
  WorkTimeBlock,
} from './types';

export function emptyConnectedWorkState(): ConnectedWorkState {
  return {
    itemLinks: [],
    contextDocLinks: [],
    calendarSubscriptions: [],
    timeBlocks: [],
    dashboardViews: [],
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function success(state: ConnectedWorkState, id?: string): OpResult {
  return { ok: true, state, id };
}

function failure(state: ConnectedWorkState, error: string): OpResult {
  return { ok: false, state, error };
}

export function normalizeResourceRef(input: ResourceRef): ResourceRef | null {
  const sourceModule = input.sourceModule;
  const resourceType = input.resourceType.trim();
  const resourceId = input.resourceId.trim();
  const partType = input.partType?.trim() || null;
  const partId = input.partId?.trim() || null;
  const revisionId = input.revisionId?.trim() || null;
  if (!sourceModule || !resourceType || !resourceId) return null;
  if ((partType && !partId) || (!partType && partId)) return null;
  return { sourceModule, resourceType, resourceId, partType, partId, revisionId };
}

export function resourceRefKey(ref: ResourceRef): string {
  return [
    ref.sourceModule,
    ref.resourceType,
    ref.resourceId,
    ref.partType ?? '',
    ref.partId ?? '',
    ref.revisionId ?? '',
  ].join('|');
}

export function addItemLink(
  state: ConnectedWorkState,
  itemId: string,
  rawSource: ResourceRef,
  relation: ItemResourceLink['relation'] = 'reference',
  addedByName?: string
): OpResult {
  const source = normalizeResourceRef(rawSource);
  if (!itemId || !source) return failure(state, 'Choose a valid resource to link.');
  const key = resourceRefKey(source);
  const existing = state.itemLinks.find(
    (link) => link.itemId === itemId && resourceRefKey(link.source) === key
  );
  if (existing) return failure(state, 'This resource is already linked to the item.');
  if (relation === 'origin' && state.itemLinks.some((l) => l.itemId === itemId && l.relation === 'origin')) {
    return failure(state, 'An origin is already recorded for this item.');
  }
  const id = createUniqueId('cwl');
  const link: ItemResourceLink = {
    id,
    itemId,
    relation,
    source,
    createdAt: nowIso(),
    ...(addedByName ? { addedByName } : {}),
  };
  return success({ ...state, itemLinks: [...state.itemLinks, link] }, id);
}

export function removeItemLink(state: ConnectedWorkState, linkId: string): OpResult {
  const link = state.itemLinks.find((row) => row.id === linkId);
  if (!link) return failure(state, 'This link is no longer available.');
  if (link.relation === 'origin') return failure(state, 'The original source cannot be unlinked.');
  return success({ ...state, itemLinks: state.itemLinks.filter((row) => row.id !== linkId) });
}

export function linkContextDoc(
  state: ConnectedWorkState,
  context: string,
  assetId: string
): OpResult {
  if (!/^(product|project):.+/.test(context) || !assetId.trim()) {
    return failure(state, 'Choose a document to link.');
  }
  const existing = state.contextDocLinks.find(
    (link) => link.context === context && link.assetId === assetId
  );
  // The same document may be linked to several contexts; each context has its own pin and link.
  if (existing) return success(state, existing.id);
  const id = createUniqueId('cwcd');
  const link: ContextDocLink = {
    id,
    context: context as ContextDocLink['context'],
    assetId,
    pinned: false,
    createdAt: nowIso(),
  };
  return success({ ...state, contextDocLinks: [...state.contextDocLinks, link] }, id);
}

export function unlinkContextDoc(state: ConnectedWorkState, linkId: string): OpResult {
  if (!state.contextDocLinks.some((link) => link.id === linkId)) {
    return failure(state, 'This document link is no longer available.');
  }
  // Removing the link keeps the Workspace file and its permissions untouched.
  return success({
    ...state,
    contextDocLinks: state.contextDocLinks.filter((link) => link.id !== linkId),
  });
}

export function toggleContextDocPin(state: ConnectedWorkState, linkId: string): OpResult {
  const link = state.contextDocLinks.find((row) => row.id === linkId);
  if (!link) return failure(state, 'This document link is no longer available.');
  return success({
    ...state,
    contextDocLinks: state.contextDocLinks.map((row) =>
      row.id === linkId ? { ...row, pinned: !row.pinned } : row
    ),
  }, link.id);
}

export function setCalendarSubscription(
  state: ConnectedWorkState,
  kind: CalendarSourceKind,
  id: string,
  enabled: boolean
): OpResult {
  if (!id.trim() || !['product', 'project', 'item'].includes(kind)) {
    return failure(state, 'Choose a valid calendar source.');
  }
  const exists = state.calendarSubscriptions.some((row) => row.kind === kind && row.id === id);
  if (enabled) {
    if (exists) return success(state);
    return success({ ...state, calendarSubscriptions: [...state.calendarSubscriptions, { kind, id }] });
  }
  if (!exists) return success(state);
  return success({
    ...state,
    calendarSubscriptions: state.calendarSubscriptions.filter(
      (row) => !(row.kind === kind && row.id === id)
    ),
  });
}

export function saveTimeBlock(
  state: ConnectedWorkState,
  input: Omit<WorkTimeBlock, 'id' | 'createdAt'>
): OpResult {
  if (!input.itemId || !input.eventId || !input.startsAt || !input.endsAt || !input.timeZone) {
    return failure(state, 'The calendar time block needs an item, event and time range.');
  }
  if (input.endsAt <= input.startsAt) {
    return failure(state, 'The end time must be after the start time.');
  }
  if (state.timeBlocks.some((row) => row.itemId === input.itemId)) {
    return failure(state, 'This item already has a scheduled time block.');
  }
  if (state.timeBlocks.some((row) => row.eventId === input.eventId)) {
    return failure(state, 'This calendar event is already linked to Work.');
  }
  const id = createUniqueId('cwtb');
  const block: WorkTimeBlock = { ...input, id, createdAt: nowIso() };
  return success({ ...state, timeBlocks: [...state.timeBlocks, block] }, id);
}

export function saveDashboardView(
  state: ConnectedWorkState,
  input: {
    id?: string;
    context: string;
    name: string;
    scope: DashboardScope;
    groupBy: DashboardGroupBy;
  }
): OpResult {
  const name = input.name.trim();
  if (!name || name.length > 80) {
    return failure(state, 'Enter a dashboard name of 1 to 80 characters.');
  }
  if (!/^(product|project):.+/.test(input.context)) {
    return failure(state, 'This dashboard context is unavailable.');
  }
  if (!['all', 'open'].includes(input.scope) || !['status', 'team', 'project'].includes(input.groupBy)) {
    return failure(state, 'Choose a valid dashboard scope and grouping.');
  }
  // Names are unique per owner; one saved view is the whole owner's definition, not a frozen focus.
  const duplicate = state.dashboardViews.find(
    (view) =>
      view.id !== input.id &&
      view.name.trim().toLowerCase() === name.toLowerCase()
  );
  if (duplicate) return failure(state, 'A saved view with this name already exists.');
  const existing = input.id ? state.dashboardViews.find((view) => view.id === input.id) : undefined;
  if (existing) {
    const next = state.dashboardViews.map((view) =>
      view.id === existing.id
        ? { ...view, name, context: input.context as WorkDashboardView['context'], scope: input.scope, groupBy: input.groupBy }
        : view
    );
    return success({ ...state, dashboardViews: next }, existing.id);
  }
  const id = createUniqueId('cwdv');
  const view: WorkDashboardView = {
    id,
    context: input.context as WorkDashboardView['context'],
    name,
    scope: input.scope,
    groupBy: input.groupBy,
    createdAt: nowIso(),
  };
  return success({ ...state, dashboardViews: [...state.dashboardViews, view] }, id);
}

export function deleteDashboardView(state: ConnectedWorkState, viewId: string): OpResult {
  if (!state.dashboardViews.some((view) => view.id === viewId)) {
    return failure(state, 'This saved view is no longer available.');
  }
  // Deleting a saved view removes only its definition; Work items never change.
  return success({ ...state, dashboardViews: state.dashboardViews.filter((view) => view.id !== viewId) });
}

export function createConnectedWorkStore(initial?: Partial<ConnectedWorkState>) {
  const listeners = new Set<() => void>();
  let state: ConnectedWorkState = { ...emptyConnectedWorkState(), ...initial };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => state,
    patch(next: ConnectedWorkState) {
      state = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

export type ConnectedWorkStore = ReturnType<typeof createConnectedWorkStore>;

let sessions = new WeakMap<object, Map<string, ConnectedWorkStore>>();
const resetListeners = new Set<() => void>();

registerStoreReset(() => {
  sessions = new WeakMap();
  for (const notify of [...resetListeners]) notify();
});

export function subscribeConnectedWorkReset(listener: () => void) {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

/** One store per provider lifetime, session epoch, organization and user. */
export function connectedWorkSessionStore(provider: object, scope: string): ConnectedWorkStore {
  let scopes = sessions.get(provider);
  if (!scopes) {
    scopes = new Map();
    sessions.set(provider, scopes);
  }
  let store = scopes.get(scope);
  if (!store) {
    store = createConnectedWorkStore();
    scopes.set(scope, store);
  }
  return store;
}
