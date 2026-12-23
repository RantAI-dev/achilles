import type { TaskItem, TaskProject } from '../../../../types/achilles';
import type {
  AuditEntry,
  CatalogFilter,
  Decision,
  Feature,
  FeatureDocument,
  FeatureStage,
  ProductWorkspaceState,
} from './types';
import { FEATURE_STAGES, productIdOf } from './types';
import { newId, normalizeText, unique } from './util';
import { countOf } from '../../serverWork/items/labels';

export interface CatalogFeatureRow {
  feature: Feature;
  parent?: Feature;
  children: Feature[];
}

function uniqueByFeatures(features: Feature[]): Feature[] {
  const seen = new Set<string>();
  const out: Feature[] = [];
  for (const feature of features) {
    if (seen.has(feature.id)) continue;
    seen.add(feature.id);
    out.push(feature);
  }
  return out;
}

export function featuresOfProduct(state: ProductWorkspaceState): Feature[] {
  return state.features.filter((feature) => feature.productKey === state.productKey);
}

export function featureById(state: ProductWorkspaceState, id?: string): Feature | undefined {
  return id ? state.features.find((feature) => feature.id === id) : undefined;
}

export function areasOfProduct(state: ProductWorkspaceState) {
  return state.areas;
}

export function rootFeatures(state: ProductWorkspaceState, areaId?: string): Feature[] {
  return featuresOfProduct(state).filter(
    (feature) => !feature.parentId && (!areaId || feature.areaId === areaId)
  );
}

export function childFeatures(state: ProductWorkspaceState, featureId: string): Feature[] {
  return featuresOfProduct(state).filter((feature) => feature.parentId === featureId);
}

/** Feature itself plus every descendant, depth-first in catalog order. */
export function descendantFeatures(state: ProductWorkspaceState, featureId: string): Feature[] {
  const root = featureById(state, featureId);
  if (!root) return [];
  const out: Feature[] = [root];
  for (const child of childFeatures(state, featureId)) out.push(...descendantFeatures(state, child.id));
  return out;
}

export function descendantFeatureIds(state: ProductWorkspaceState, featureId: string): string[] {
  return descendantFeatures(state, featureId).map((feature) => feature.id);
}

export function featureChain(state: ProductWorkspaceState, feature: Feature): Feature[] {
  const chain: Feature[] = [];
  let current: Feature | undefined = feature;
  const seen = new Set<string>();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.unshift(current);
    current = current.parentId ? featureById(state, current.parentId) : undefined;
  }
  return chain;
}

export function filterCatalog(
  state: ProductWorkspaceState,
  filter: CatalogFilter,
  ownerName: (id: string) => string
): { rows: CatalogFeatureRow[]; matchCount: number; areaMatches: Record<string, number> } {
  const query = normalizeText(filter.query);
  const all = featuresOfProduct(state);
  const matches = all.filter((feature) => {
    if (feature.stage === 'Retired' && !filter.showRetired) return false;
    if (filter.areaId && feature.areaId !== filter.areaId) return false;
    if (filter.stage !== 'All' && feature.stage !== filter.stage) return false;
    if (!query) return true;
    return [feature.name, feature.summary, ownerName(feature.ownerId)]
      .join(' ')
      .toLowerCase()
      .includes(query);
  });
  const matchingIds = new Set(matches.map((feature) => feature.id));
  const active = !!query || filter.stage !== 'All' || !!filter.areaId;
  const rows: CatalogFeatureRow[] = [];
  const areaMatches: Record<string, number> = {};
  for (const match of matches) {
    areaMatches[match.areaId] = (areaMatches[match.areaId] ?? 0) + 1;
  }
  if (active) {
    const orderedMatches = all
      .filter((feature) => matchingIds.has(feature.id))
      .sort((a, b) => {
        const rootA = a.parentId ?? a.id;
        const rootB = b.parentId ?? b.id;
        return rootA.localeCompare(rootB) || (a.parentId ? 1 : 0) - (b.parentId ? 1 : 0);
      });
    for (const feature of orderedMatches) {
      rows.push({
        feature,
        parent: feature.parentId ? featureById(state, feature.parentId) : undefined,
        children: childFeatures(state, feature.id),
      });
    }
  } else {
    const visibleIds = new Set(matches.map((feature) => feature.id));
    const visit = (feature: Feature, parent?: Feature) => {
      if (!visibleIds.has(feature.id)) return;
      const child = childFeatures(state, feature.id).filter((entry) => visibleIds.has(entry.id));
      rows.push({ feature, parent, children: child });
      for (const entry of child) visit(entry, feature);
    };
    for (const root of all.filter((feature) => !feature.parentId)) visit(root);
  }
  return { rows, matchCount: matches.length, areaMatches };
}

export interface FeatureInput {
  name: string;
  summary: string;
  areaId: string;
  parentId?: string;
  ownerId: string;
  stage: FeatureStage;
  dependsOn: string[];
  effectiveDate?: string;
  replacementId?: string;
  migrationNote?: string;
}

export function reachesFeature(
  state: ProductWorkspaceState,
  fromId: string,
  targetId: string,
  seen = new Set<string>(),
  pool?: Feature[]
): boolean {
  if (fromId === targetId) return true;
  if (seen.has(fromId)) return false;
  seen.add(fromId);
  const from = pool
    ? pool.find((feature) => feature.id === fromId)
    : featureById(state, fromId);
  if (!from) return false;
  return from.dependsOn.some((dep) => reachesFeature(state, dep, targetId, seen, pool));
}

export function validateFeatureInput(
  state: ProductWorkspaceState,
  input: FeatureInput,
  editingId?: string,
  allFeatures: Feature[] = []
): string | null {
  const name = input.name.trim();
  if (!name) return 'Enter a feature name.';
  if (name.length > 120) return 'Keep the feature name under 120 characters.';
  if (!input.ownerId) return 'Choose a feature owner.';
  if (!state.areas.some((area) => area.id === input.areaId)) return 'Choose an area in this product.';
  const parent = featureById(state, input.parentId);
  if (input.parentId) {
    if (!parent) return 'Choose a parent in this product.';
    if (parent.productKey !== state.productKey) return 'The parent must belong to this product.';
    if (parent.areaId !== input.areaId) return 'Choose a parent in the same area.';
    if (parent.parentId) return 'Subfeatures cannot have child features.';
  }
  const editing = featureById(state, editingId);
  if (editing && parent?.id === editing.id) return 'A feature cannot be its own parent.';
  if (editing && parent && descendantFeatureIds(state, editing.id).includes(parent.id)) {
    return 'Move a feature under one of its own descendants would create a loop.';
  }
  if (editing && childFeatures(state, editing.id).length > 0 && input.parentId) {
    return 'A feature with subfeatures stays at the top level.';
  }
  const depth = parent ? 1 : 0;
  if (depth > 1) return 'Features support at most two levels.';
  if (editing) {
    const subtree = descendantFeatures(state, editing.id);
    for (const node of subtree) {
      const nextDepth = depth + (node.id === editing.id ? 0 : 1);
      if (nextDepth > 1) return 'Features support at most two levels.';
    }
  }
  const siblings = featuresOfProduct(state).filter(
    (feature) =>
      feature.id !== editingId &&
      feature.areaId === input.areaId &&
      (feature.parentId ?? '') === (input.parentId ?? '')
  );
  if (siblings.some((feature) => normalizeText(feature.name) === normalizeText(name))) {
    return 'Choose a different name within this group.';
  }
  const pool = uniqueByFeatures([...featuresOfProduct(state), ...allFeatures]);
  const deps = unique(input.dependsOn);
  if (deps.includes(editingId ?? '__new__')) return 'A feature cannot depend on itself.';
  for (const depId of deps) {
    if (depId === editingId) return 'A feature cannot depend on itself.';
    const dep = pool.find((feature) => feature.id === depId);
    if (!dep) return 'Choose a dependency in the catalog.';
    if (editingId && reachesFeature(state, depId, editingId, new Set(), pool)) {
      return 'This dependency creates a cycle.';
    }
  }
  if (input.stage === 'Retired' && (!editing || editing.stage !== 'Retired')) {
    const retireError = validateRetire(state, editing, [], 0);
    if (retireError) return retireError;
  }
  return null;
}

export function validateRetire(
  state: ProductWorkspaceState,
  feature: Feature | undefined,
  openWorkIds: string[],
  plannedReleaseCount: number,
  allFeatures: Feature[] = []
): string | null {
  if (!feature) return 'Feature not found.';
  const activeChildren = childFeatures(state, feature.id).filter((child) => child.stage !== 'Retired');
  const incoming = uniqueByFeatures([...featuresOfProduct(state), ...allFeatures]).filter(
    (other) =>
      other.id !== feature.id &&
      other.stage !== 'Retired' &&
      other.dependsOn.includes(feature.id)
  );
  const work = openWorkIds.filter(() => true);
  const issues: string[] = [];
  if (activeChildren.length) issues.push(`Retire or move ${countOf(activeChildren.length, 'active subfeature')}.`);
  if (incoming.length) {
    issues.push(`Remove incoming dependencies from ${incoming.map((entry) => entry.name).join(', ')}.`);
  }
  if (work.length) issues.push(`Resolve ${countOf(work.length, 'open work item')} linked to this feature.`);
  if (plannedReleaseCount > 0) issues.push('Remove this feature from planned releases.');
  if (issues.length) return `Resolve active work, subfeatures and planned releases before retiring. ${issues.join(' ')}`;
  return null;
}

export interface StageChangeContext {
  allFeatures?: Feature[];
  reason?: string;
  effectiveDate?: string;
  replacementId?: string;
  migrationNote?: string;
  openWorkIds?: string[];
  plannedReleaseCount?: number;
}

export function validateStageChange(
  state: ProductWorkspaceState,
  feature: Feature,
  next: FeatureStage,
  context: StageChangeContext = {}
): string | null {
  if (feature.stage === next) return null;
  if (!FEATURE_STAGES.includes(next)) return 'Choose a valid lifecycle stage.';
  const reason = context.reason?.trim() ?? '';
  if (next === 'Retired') {
    if (feature.stage === 'Live') return 'Live features can only move to Deprecated.';
    if (feature.stage === 'Retired') return 'Choose a valid lifecycle stage.';
    return validateRetire(
      state,
      feature,
      context.openWorkIds ?? [],
      context.plannedReleaseCount ?? 0,
      context.allFeatures ?? []
    );
  }
  if (next === 'Deprecated') {
    if (feature.stage === 'Planned') {
      return 'Planned features can move to Beta, Live or Retired.';
    }
    if (!reason) return 'Add a reason for deprecating this feature.';
    if (feature.stage === 'Live') {
      if (!context.effectiveDate) return 'Choose an effective date for the deprecation.';
      if (context.replacementId && !context.migrationNote?.trim()) {
        return 'Add a migration message when a replacement feature is named.';
      }
    }
    return null;
  }
  if (next === 'Planned') {
    if (feature.stage === 'Beta') {
      return reason ? null : 'Add a reason when moving a feature back to Planned.';
    }
    return `A ${feature.stage} feature cannot move to Planned.`;
  }
  if (next === 'Live') {
    if (feature.stage === 'Planned' || feature.stage === 'Beta') return null;
    if (feature.stage === 'Deprecated') {
      return reason ? null : 'Add a reason when restoring a deprecated feature.';
    }
    return `A ${feature.stage} feature cannot move to Live.`;
  }
  if (next === 'Beta') {
    if (feature.stage === 'Planned') return null;
    return `A ${feature.stage} feature cannot move to Beta.`;
  }
  if (feature.stage === 'Retired') return 'Retired features can only return to Deprecated.';
  return null;
}

export function nextFeatureId(state: ProductWorkspaceState): string {
  let n = state.features.length + 1;
  let id = `ft-${n}`;
  while (state.features.some((feature) => feature.id === id)) {
    n += 1;
    id = `ft-${n}`;
  }
  return id;
}

export function nextAreaId(state: ProductWorkspaceState): string {
  let n = state.areas.length + 1;
  let id = `a-${n}`;
  while (state.areas.some((area) => area.id === id)) {
    n += 1;
    id = `a-${n}`;
  }
  return id;
}

export function makeFeatureAudit(
  actorId: string,
  text: string,
  at: string
): AuditEntry {
  return { id: newId('aud'), actorId, at, text };
}

export function buildFeature(
  state: ProductWorkspaceState,
  input: FeatureInput,
  actorId: string,
  at: string
): Feature {
  const feature: Feature = {
    id: nextFeatureId(state),
    productKey: state.productKey,
    areaId: input.areaId,
    parentId: input.parentId || undefined,
    name: input.name.trim(),
    summary: input.summary.trim(),
    ownerId: input.ownerId,
    stage: input.stage,
    dependsOn: unique(input.dependsOn),
    effectiveDate: input.effectiveDate,
    replacementId: input.replacementId,
    migrationNote: input.migrationNote,
    documents: [],
    decisions: [],
    audit: [makeFeatureAudit(actorId, `Created as ${input.stage}`, at)],
  };
  return feature;
}

export function updateFeatureRecord(
  existing: Feature,
  input: FeatureInput,
  actorId: string,
  at: string,
  reason?: string
): Feature {
  const stageChanged = existing.stage !== input.stage;
  const next: Feature = {
    ...existing,
    name: input.name.trim(),
    summary: input.summary.trim(),
    areaId: input.areaId,
    parentId: input.parentId || undefined,
    ownerId: input.ownerId,
    stage: input.stage,
    dependsOn: unique(input.dependsOn),
    effectiveDate: input.stage === 'Deprecated' ? input.effectiveDate : undefined,
    replacementId: input.stage === 'Deprecated' ? input.replacementId || undefined : undefined,
    migrationNote: input.stage === 'Deprecated' ? input.migrationNote?.trim() || undefined : undefined,
    audit: [
      makeFeatureAudit(
        actorId,
        stageChanged
          ? `Updated ${input.name.trim()} · ${existing.stage} → ${input.stage}${reason ? ` · ${reason.trim()}` : ''}`
          : `Updated ${input.name.trim()}`,
        at
      ),
      ...existing.audit,
    ],
  };
  return next;
}

export function moveSubtreeToArea(
  features: Feature[],
  rootId: string,
  areaId: string
): Feature[] {
  const parentIds = new Set<string>([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const feature of features) {
      if (feature.parentId && parentIds.has(feature.parentId) && !parentIds.has(feature.id)) {
        parentIds.add(feature.id);
        changed = true;
      }
    }
  }
  return features.map((feature) => (parentIds.has(feature.id) ? { ...feature, areaId } : feature));
}

export function addFeatureDocument(
  input: { title: string; reference: string; revision?: string },
  actorId: string,
  at: string
): FeatureDocument {
  return {
    id: newId('doc'),
    title: input.title.trim(),
    reference: input.reference.trim(),
    revision: input.revision?.trim() || undefined,
    addedBy: actorId,
    addedAt: at,
  };
}

export function addFeatureDecision(
  input: { title: string; reason: string; supersedesId?: string },
  actorId: string,
  at: string
): Decision {
  return {
    id: newId('dec'),
    title: input.title.trim(),
    reason: input.reason.trim(),
    actorId,
    at,
    supersedesId: input.supersedesId || undefined,
  };
}

export function relativeFeatureIds(state: ProductWorkspaceState, featureId: string): string[] {
  return descendantFeatureIds(state, featureId);
}

export function productLabel(key: string): string {
  return productIdOf(key);
}

export function featureProjectIds(
  items: TaskItem[],
  projects: TaskProject[]
): string[] {
  const visible = new Set(projects.map((project) => project.id));
  return unique(
    items
      .map((item) => item.projectId)
      .filter((id): id is string => !!id && visible.has(id))
  );
}
