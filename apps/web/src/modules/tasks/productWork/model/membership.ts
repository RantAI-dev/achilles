import type { TaskItem, TaskProject } from '../../../../types/achilles';
import type { ContextKey, WorkTeams } from '../../workTeams/contract';
import type {
  Feature,
  MembershipReasons,
  ProductKey,
  ProductWorkspaceState,
  ProjectScope,
} from './types';
import { asProductKey, isProductKey, projectIdOf } from './types';
import { descendantFeatureIds, featureById } from './catalog';
import { normalizeProjectId, unique } from './util';

export function linkedProjectIds(teams: WorkTeams, key: ContextKey): string[] {
  if (!isProductKey(key)) return [];
  const raw = teams.productProjects?.(key) ?? [];
  return unique(raw.map(normalizeProjectId).filter(Boolean));
}

export function scopeForProject(
  state: ProductWorkspaceState | undefined,
  projectId: string
): ProjectScope {
  return state?.projectScopes[projectId] ?? { mode: 'all', itemIds: [] };
}

export function projectContributes(
  state: ProductWorkspaceState | undefined,
  projectId: string | undefined,
  itemId: string
): boolean {
  if (!projectId) return false;
  const scope = scopeForProject(state, projectId);
  return scope.mode === 'all' || scope.itemIds.includes(itemId);
}

export function directLinked(state: ProductWorkspaceState | undefined, itemId: string): boolean {
  return !!state && state.directTaskIds.includes(itemId);
}

export function featureIdsLinkedToItem(
  state: ProductWorkspaceState | undefined,
  itemId: string
): string[] {
  if (!state) return [];
  return unique(
    (state.featureLinks[itemId] ?? []).filter((featureId) => !!featureById(state, featureId))
  );
}

export function reasonsForTask(
  state: ProductWorkspaceState | undefined,
  teams: WorkTeams,
  key: ContextKey,
  task: TaskItem
): MembershipReasons {
  if (isProductKey(key)) {
    const productState = state?.productKey === key ? state : undefined;
    const direct = directLinked(productState, task.id);
    const featureIds = featureIdsLinkedToItem(productState, task.id);
    const linked = linkedProjectIds(teams, key);
    const projectIds = linked.filter(
      (projectId) => task.projectId === projectId && projectContributes(productState, projectId, task.id)
    );
    return { direct, featureIds, projectIds };
  }
  const projectId = projectIdOf(key);
  return {
    direct: false,
    featureIds: [],
    projectIds: task.projectId === projectId ? [projectId] : [],
  };
}

export function hasMembershipReasons(reasons: MembershipReasons): boolean {
  return reasons.direct || reasons.featureIds.length > 0 || reasons.projectIds.length > 0;
}

export function isTaskInContext(
  state: ProductWorkspaceState | undefined,
  teams: WorkTeams,
  key: ContextKey,
  task: TaskItem
): boolean {
  return hasMembershipReasons(reasonsForTask(state, teams, key, task));
}

export interface ProductWorkRow {
  task: TaskItem;
  reasons: MembershipReasons;
  archived: boolean;
}

/** Visible items in one product, deduplicated by item ID, with independent reasons kept. */
export function productWorkRows(
  state: ProductWorkspaceState,
  teams: WorkTeams,
  key: ProductKey,
  items: TaskItem[],
  projects: TaskProject[]
): ProductWorkRow[] {
  if (!isProductKey(key)) return [];
  const productState = state.productKey === key ? state : undefined;
  const projectById = new Map(projects.map((project) => [project.id, project]));
  const seen = new Set<string>();
  const rows: ProductWorkRow[] = [];
  for (const task of items) {
    if (seen.has(task.id)) continue;
    const reasons = reasonsForTask(productState, teams, key, task);
    if (!hasMembershipReasons(reasons)) continue;
    seen.add(task.id);
    const project = task.projectId ? projectById.get(task.projectId) : undefined;
    rows.push({ task, reasons, archived: project?.status === 'archived' });
  }
  return rows;
}

export interface FeatureWorkRow {
  task: TaskItem;
  featureIds: string[];
}

export function featureWorkRows(
  state: ProductWorkspaceState,
  items: TaskItem[],
  projects: TaskProject[],
  featureId: string,
  includeSubfeatures = true
): FeatureWorkRow[] {
  if (!featureById(state, featureId)) return [];
  const projectIds = new Set(projects.map((project) => project.id));
  const allowed = new Set(
    includeSubfeatures ? descendantFeatureIds(state, featureId) : [featureId]
  );
  const seen = new Set<string>();
  const rows: FeatureWorkRow[] = [];
  for (const task of items) {
    if (seen.has(task.id)) continue;
    if (task.projectId && !projectIds.has(task.projectId)) continue;
    const ids = (state.featureLinks[task.id] ?? []).filter((id) => allowed.has(id));
    if (!ids.length) continue;
    seen.add(task.id);
    rows.push({ task, featureIds: unique(ids) });
  }
  return rows;
}

export function featureIdsForTaskInProduct(state: ProductWorkspaceState, taskId: string): string[] {
  return (state.featureLinks[taskId] ?? []).filter((id) => !!featureById(state, id));
}

export function itemFeatureIds(state: ProductWorkspaceState, task: TaskItem): string[] {
  return unique(
    Object.values(state.featureLinks)
      .flat()
      .filter((id) => !!featureById(state, id) && featureById(state, id)?.productKey === state.productKey)
  ).filter((featureId) =>
    (state.featureLinks[task.id] ?? []).includes(featureId)
  );
}

/** Remove one reason without touching the others; returns a new state. */
export function withoutDirectLink(
  state: ProductWorkspaceState,
  itemId: string
): ProductWorkspaceState {
  if (!state.directTaskIds.includes(itemId)) return state;
  return {
    ...state,
    directTaskIds: state.directTaskIds.filter((id) => id !== itemId),
    itemVersions: bumpVersion(state.itemVersions, itemId),
  };
}

export function withDirectLink(
  state: ProductWorkspaceState,
  itemId: string
): ProductWorkspaceState {
  if (state.directTaskIds.includes(itemId)) return state;
  return {
    ...state,
    directTaskIds: [...state.directTaskIds, itemId],
    itemVersions: bumpVersion(state.itemVersions, itemId),
  };
}

export function setFeatureLinks(
  state: ProductWorkspaceState,
  itemId: string,
  featureIds: string[]
): ProductWorkspaceState {
  const valid = unique(
    featureIds.filter((id) => {
      const feature = featureById(state, id);
      return !!feature && feature.productKey === state.productKey;
    })
  );
  const previous = state.featureLinks[itemId] ?? [];
  if (previous.length === valid.length && previous.every((id) => valid.includes(id))) return state;
  const nextLinks = { ...state.featureLinks };
  if (valid.length) nextLinks[itemId] = valid;
  else delete nextLinks[itemId];
  return {
    ...state,
    featureLinks: nextLinks,
    itemVersions: bumpVersion(state.itemVersions, itemId),
  };
}

export function bumpVersion(
  versions: Record<string, number>,
  itemId: string
): Record<string, number> {
  return { ...versions, [itemId]: (versions[itemId] ?? 0) + 1 };
}

export function featureNamesForItem(state: ProductWorkspaceState, itemId: string): string[] {
  return featureIdsLinkedToItem(state, itemId)
    .map((id) => featureById(state, id))
    .filter((feature): feature is Feature => !!feature)
    .map((feature) => feature.name);
}

export function featureIntegrationLinks(
  features: Feature[],
  task: TaskItem,
  allStates: ProductWorkspaceState[],
  productKey: ProductKey
): string[] {
  const ids = new Set<string>();
  for (const state of allStates) {
    if (state.productKey !== productKey) continue;
    for (const featureId of state.featureLinks[task.id] ?? []) {
      if (features.some((feature) => feature.id === featureId)) ids.add(featureId);
    }
  }
  return [...ids];
}

export function normalizeProductKey(key: string): ProductKey {
  return asProductKey(key);
}

export function itemLinksAcrossProducts(
  workspaces: Record<string, ProductWorkspaceState>,
  viewerId: string,
  allKeys: ProductKey[],
  itemId: string
): { directKeys: ProductKey[]; featureIds: string[] } {
  const directKeys: ProductKey[] = [];
  const featureIds: string[] = [];
  for (const key of allKeys) {
    const workspace = workspaces[`${viewerId}::${key}`];
    if (!workspace) continue;
    if (workspace.directTaskIds.includes(itemId)) directKeys.push(key);
    featureIds.push(...(workspace.featureLinks[itemId] ?? []));
  }
  return { directKeys, featureIds: unique(featureIds) };
}
