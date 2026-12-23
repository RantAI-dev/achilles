import { workParent } from '../../../../lib/workHierarchy';
import type { TaskItem, TaskProject } from '../../../../types/achilles';
import type {
  AuditEntry,
  Opportunity,
  ProductWorkspaceState,
  Release,
  ReleaseBlocker,
  ReleaseItemSnapshot,
  ReleaseReview,
  ReleaseSnapshot,
} from './types';
import { descendantFeatureIds, featureById } from './catalog';
import { newId, deepFreeze, normalizeText, unique } from './util';
import { countOf } from '../../serverWork/items/labels';

export interface ReleaseVisibility {
  items: TaskItem[];
  projects: TaskProject[];
  isMember: (itemId: string) => boolean;
}

export function isTaskDone(item: TaskItem): boolean {
  return item.completed || item.status === 'done';
}

export function deriveReleaseFeatureIds(
  state: ProductWorkspaceState,
  itemIds: string[]
): string[] {
  const out: string[] = [];
  for (const itemId of itemIds) {
    for (const featureId of state.featureLinks[itemId] ?? []) {
      const feature = featureById(state, featureId);
      if (feature && feature.productKey === state.productKey && !out.includes(featureId)) {
        out.push(featureId);
      }
    }
  }
  return out;
}

export interface ReleaseInput {
  name: string;
  ownerId: string;
  plannedDate: string;
  notes: string;
  itemIds: string[];
  featureFocusId?: string;
}

export function validateReleaseInput(
  state: ProductWorkspaceState,
  input: ReleaseInput,
  visibility: ReleaseVisibility,
  editingId?: string
): string | null {
  const name = input.name.trim();
  if (!name) return 'Enter a release name or version.';
  if (!input.ownerId) return 'Choose a release lead.';
  if (!input.plannedDate) return 'Choose a planned date.';
  if (!input.itemIds.length) return 'Select one or more work items.';
  if (
    state.releases.some(
      (release) =>
        release.id !== editingId &&
        normalizeText(release.name) === normalizeText(name)
    )
  ) {
    return 'Use a different release name for this product.';
  }
  const visible = new Map(visibility.items.map((item) => [item.id, item]));
  const projects = new Map(visibility.projects.map((project) => [project.id, project]));
  for (const itemId of unique(input.itemIds)) {
    const item = visible.get(itemId);
    if (!item) return 'Select work that is visible in this product.';
    if (item.issueType === 'epic') return 'Epics are counted from their children and cannot be release items.';
    if (!visibility.isMember(item.id)) return 'Select work linked to this product.';
    if (item.projectId) {
      const project = projects.get(item.projectId);
      if (!project) return 'Select work in a readable project.';
      if (project.status === 'archived') return 'Archived project work cannot join a planned release.';
    }
  }
  if (input.featureFocusId) {
    const focus = featureById(state, input.featureFocusId);
    if (!focus) return 'Choose a feature in this product.';
    const related = new Set(descendantFeatureIds(state, focus.id));
    const linked = input.itemIds.some((itemId) =>
      (state.featureLinks[itemId] ?? []).some((featureId) => related.has(featureId))
    );
    if (!linked) return 'Select work linked to this feature or its subfeatures.';
  }
  return null;
}

export function releaseBlockers(
  _state: ProductWorkspaceState,
  release: Release,
  visibility: ReleaseVisibility
): ReleaseBlocker[] {
  const visible = new Map(visibility.items.map((item) => [item.id, item]));
  const projects = new Map(visibility.projects.map((project) => [project.id, project]));
  const byKey = new Map<string, TaskItem>();
  for (const item of visibility.items) {
    if (item.key) byKey.set(item.key, item);
    byKey.set(item.id, item);
  }
  const blockers: ReleaseBlocker[] = [];
  const seen = new Set<string>();
  for (const itemId of unique(release.itemIds)) {
    if (seen.has(itemId)) continue;
    seen.add(itemId);
    const item = visible.get(itemId);
    if (!item) {
      blockers.push({
        itemId,
        title: 'Restricted or unavailable item',
        reason: 'No longer visible or access was removed.',
        visible: false,
      });
      continue;
    }
    if (item.projectId) {
      const project = projects.get(item.projectId);
      if (!project) {
        blockers.push({
          itemId,
          title: item.title,
          reason: 'The project is restricted or unavailable.',
          visible: true,
        });
        continue;
      }
      if (project.status === 'archived') {
        blockers.push({
          itemId,
          title: item.title,
          reason: 'The project is archived.',
          visible: true,
        });
      }
    }
    if (!visibility.isMember(item.id)) {
      blockers.push({ itemId, title: item.title, reason: 'No longer in product scope.', visible: true });
    }
    if (!isTaskDone(item)) {
      blockers.push({ itemId, title: item.title, reason: 'Work is not done.', visible: true });
    }
    const openSubtasks = (item.subtasks ?? []).filter((subtask) => !subtask.done);
    if (openSubtasks.length) {
      blockers.push({
        itemId,
        title: item.title,
        reason: `${countOf(openSubtasks.length, 'open subtask')} left.`,
        visible: true,
      });
    }
    const openChildren = visibility.items.filter(
      (other) => workParent(other) === item.id && !isTaskDone(other)
    );
    if (openChildren.length) {
      blockers.push({
        itemId,
        title: item.title,
        reason: `${countOf(openChildren.length, 'child item')} still open.`,
        visible: true,
      });
    }
    if (item.blockedByKey) {
      const dep = byKey.get(item.blockedByKey);
      if (!dep) {
        blockers.push({
          itemId,
          title: item.title,
          reason: 'A dependency is not complete or not visible.',
          visible: true,
        });
      } else if (!isTaskDone(dep)) {
        blockers.push({
          itemId,
          title: item.title,
          reason: `Waiting for ${dep.key ?? dep.title}.`,
          visible: true,
        });
      }
    }
  }
  return blockers;
}

function hashText(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function releaseToken(
  state: ProductWorkspaceState,
  release: Release,
  visibility: ReleaseVisibility
): string {
  const visible = new Map(visibility.items.map((item) => [item.id, item]));
  const itemPart = unique(release.itemIds)
    .map((itemId) => {
      const item = visible.get(itemId);
      if (!item) return `${itemId}:restricted`;
      return [
        item.id,
        state.itemVersions[item.id] ?? 0,
        item.title,
        item.status,
        item.completed ? '1' : '0',
        item.projectId ?? '',
        workParent(item) ?? '',
        item.blockedByKey ?? '',
        (item.subtasks ?? []).map((subtask) => `${subtask.id}:${subtask.done ? '1' : '0'}`).join(','),
        (state.featureLinks[item.id] ?? []).join(','),
      ].join(':');
    })
    .join('|');
  const featurePart = deriveReleaseFeatureIds(state, release.itemIds)
    .map((featureId) => {
      const feature = featureById(state, featureId);
      return `${featureId}:${feature?.name ?? ''}:${feature?.stage ?? ''}`;
    })
    .join('|');
  const featureIdSet = new Set(deriveReleaseFeatureIds(state, release.itemIds));
  const feedbackPart = state.opportunities
    .filter(
      (opportunity) =>
        opportunity.itemIds.some((id) => release.itemIds.includes(id)) ||
        opportunity.featureIds.some((id) => featureIdSet.has(id))
    )
    .map(
      (opportunity) =>
        `${opportunity.id}:${opportunity.title}:${opportunity.priority}:${opportunity.stage}:${opportunity.itemIds.join(',')}:${opportunity.featureIds.join(',')}:${opportunity.resolvedReleaseId ?? ''}`
    )
    .join('|');
  const scope = [
    release.id,
    release.version,
    release.name,
    release.ownerId,
    release.plannedDate,
    release.notes,
    unique(release.itemIds).join(','),
    itemPart,
    featurePart,
    feedbackPart,
  ].join('::');
  return `rev-${hashText(scope)}`;
}

export function reviewRelease(
  state: ProductWorkspaceState,
  releaseId: string,
  visibility: ReleaseVisibility
): ReleaseReview | null {
  const release = state.releases.find((entry) => entry.id === releaseId);
  if (!release) return null;
  const blockers = release.status === 'Released' ? [] : releaseBlockers(state, release, visibility);
  const token = releaseToken(state, release, visibility);
  return {
    blockers,
    token,
    visibleItems: unique(release.itemIds)
      .map((id) => visibility.items.find((item) => item.id === id))
      .filter((item): item is TaskItem => !!item),
    featureIds: deriveReleaseFeatureIds(state, release.itemIds),
  };
}

export function makeRelease(
  state: ProductWorkspaceState,
  input: ReleaseInput,
  actorId: string,
  at: string
): Release {
  const history: AuditEntry = {
    id: newId('hist'),
    at,
    actorId,
    text: `Planned ${input.name.trim()}`,
  };
  return {
    id: newId('rel'),
    productKey: state.productKey,
    name: input.name.trim(),
    ownerId: input.ownerId,
    plannedDate: input.plannedDate,
    notes: input.notes.trim(),
    status: 'Planned',
    itemIds: unique(input.itemIds),
    version: 1,
    createdAt: at,
    createdBy: actorId,
    corrections: [],
    history: [history],
  };
}

export function updateReleaseRecord(
  existing: Release,
  input: ReleaseInput,
  actorId: string,
  at: string
): Release {
  return {
    ...existing,
    name: input.name.trim(),
    ownerId: input.ownerId,
    plannedDate: input.plannedDate,
    notes: input.notes.trim(),
    itemIds: unique(input.itemIds),
    version: existing.version + 1,
    reviewToken: undefined,
    history: [
      {
        id: newId('hist'),
        at,
        actorId,
        text: `Edited ${input.name.trim()}`,
      },
      ...existing.history,
    ],
  };
}

export function relatedOpportunities(
  state: ProductWorkspaceState,
  release: Release
): Opportunity[] {
  const scope = new Set(release.itemIds);
  const features = new Set(deriveReleaseFeatureIds(state, release.itemIds));
  return state.opportunities.filter(
    (opportunity) =>
      opportunity.itemIds.some((id) => scope.has(id)) ||
      opportunity.featureIds.some((id) => features.has(id)) ||
      opportunity.resolvedReleaseId === release.id
  );
}

export function opportunityCompletingRelease(
  opportunity: Opportunity,
  unionReleasedIds: Set<string>,
  state: ProductWorkspaceState
): boolean {
  if (opportunity.productKey !== state.productKey) return false;
  if (opportunity.itemIds.length === 0) return false;
  return opportunity.itemIds.every((itemId) => unionReleasedIds.has(itemId));
}

function confirmedSnapshot(
  state: ProductWorkspaceState,
  release: Release,
  visibility: ReleaseVisibility,
  actorId: string,
  now: string
): ReleaseSnapshot {
  const items = unique(release.itemIds)
    .map((id) => visibility.items.find((item) => item.id === id))
    .filter((item): item is TaskItem => !!item);
  const projects = new Map(visibility.projects.map((project) => [project.id, project]));
  const featureIds = deriveReleaseFeatureIds(state, release.itemIds);
  const features = featureIds
    .map((id) => featureById(state, id))
    .filter((feature): feature is NonNullable<typeof feature> => !!feature)
    .map((feature) => ({ id: feature.id, name: feature.name }));
  const union = new Set<string>();
  for (const entry of state.releases) {
    if (entry.id === release.id || entry.status !== 'Released') continue;
    for (const id of entry.snapshot?.itemIds ?? entry.itemIds) union.add(id);
  }
  for (const id of release.itemIds) union.add(id);
  const resolving = state.opportunities.filter(
    (opportunity) =>
      opportunity.resolvedReleaseId === release.id ||
      (!opportunity.resolvedReleaseId &&
        opportunityCompletingRelease(opportunity, union, state))
  );
  const feedbackIds = new Set(resolving.map((opportunity) => opportunity.id));
  for (const opportunity of relatedOpportunities(state, release)) feedbackIds.add(opportunity.id);
  const feedback = state.opportunities
    .filter((opportunity) => feedbackIds.has(opportunity.id))
    .map((opportunity) => ({ id: opportunity.id, title: opportunity.title }));
  const itemSnapshots: ReleaseItemSnapshot[] = items.map((item) => {
    const project = item.projectId ? projects.get(item.projectId) : undefined;
    const ownFeatures = (state.featureLinks[item.id] ?? [])
      .map((id) => featureById(state, id))
      .filter((feature): feature is NonNullable<typeof feature> => !!feature && feature.productKey === state.productKey);
    return {
      id: item.id,
      title: item.title,
      projectId: item.projectId,
      projectName: project?.name,
      version: state.itemVersions[item.id] ?? 0,
      featureIds: ownFeatures.map((feature) => feature.id),
      featureNames: ownFeatures.map((feature) => feature.name),
    };
  });
  return {
    name: release.name,
    notes: release.notes,
    leadId: release.ownerId,
    plannedDate: release.plannedDate,
    releasedAt: now,
    confirmedBy: actorId,
    itemIds: unique(release.itemIds),
    items: itemSnapshots,
    features,
    feedback,
    decisions: [
      `Confirmed ${release.name} by ${actorId} at ${now}.`,
      ...resolving.map((opportunity) => `Feedback completed: ${opportunity.title}.`),
    ],
  };
}

export interface ConfirmReleaseInput extends ReleaseVisibility {
  actorId: string;
  now: string;
  token?: string;
}

export function confirmRelease(
  state: ProductWorkspaceState,
  releaseId: string,
  input: ConfirmReleaseInput
): { ok: boolean; error?: string; state: ProductWorkspaceState; snapshot?: ReleaseSnapshot } {
  const release = state.releases.find((entry) => entry.id === releaseId);
  if (!release) return { ok: false, error: 'Release not found.', state };
  if (release.status === 'Released') {
    return { ok: true, state, snapshot: release.snapshot };
  }
  if (!release.itemIds.length) return { ok: false, error: 'Select one or more work items.', state };
  const review = reviewRelease(state, releaseId, input);
  if (!review) return { ok: false, error: 'Release not found.', state };
  if (review.blockers.length) {
    return { ok: false, error: 'Resolve release blockers before confirming.', state };
  }
  if (!input.token || input.token !== review.token) {
    return { ok: false, error: 'The release scope has changed. Review the release again.', state };
  }
  const snapshot = deepFreeze(confirmedSnapshot(state, release, input, input.actorId, input.now));
  const union = new Set<string>(release.itemIds);
  for (const entry of state.releases) {
    if (entry.id === release.id || entry.status !== 'Released') continue;
    for (const id of entry.snapshot?.itemIds ?? entry.itemIds) union.add(id);
  }
  const opportunities = state.opportunities.map((opportunity) => {
    if (opportunity.resolvedReleaseId) return opportunity;
    if (opportunity.productKey !== state.productKey) return opportunity;
    if (!opportunityCompletingRelease(opportunity, union, state)) return opportunity;
    return { ...opportunity, resolvedReleaseId: release.id };
  });
  const historyEntry: AuditEntry = {
    id: newId('hist'),
    at: input.now,
    actorId: input.actorId,
    text: `Confirmed ${release.name} · ${countOf(snapshot.itemIds.length, 'item')}`,
  };
  const nextRelease: Release = {
    ...release,
    status: 'Released',
    releasedAt: input.now,
    snapshot,
    reviewToken: undefined,
    history: [historyEntry, ...release.history],
  };
  return {
    ok: true,
    snapshot,
    state: {
      ...state,
      opportunities,
      releases: state.releases.map((entry) =>
        entry.id === release.id ? nextRelease : entry
      ),
    },
  };
}

export function recordReleaseCorrection(
  state: ProductWorkspaceState,
  releaseId: string,
  note: string,
  actorId: string,
  at: string
): { state: ProductWorkspaceState; error?: string } {
  const release = state.releases.find((entry) => entry.id === releaseId);
  if (!release) return { state, error: 'Release not found.' };
  if (release.status !== 'Released') return { state, error: 'Corrections apply to released versions.' };
  if (!note.trim()) return { state, error: 'Describe the correction.' };
  const correction = { id: newId('cor'), note: note.trim(), actorId, at };
  const next: Release = {
    ...release,
    corrections: [...release.corrections, correction],
    history: [
      { id: newId('hist'), at, actorId, text: `Correction recorded: ${note.trim()}` },
      ...release.history,
    ],
  };
  return {
    state: {
      ...state,
      releases: state.releases.map((entry) => (entry.id === releaseId ? next : entry)),
    },
  };
}

export function snapshotIntegrity(snapshot: ReleaseSnapshot): boolean {
  return Object.isFrozen(snapshot) && Object.isFrozen(snapshot.items);
}
