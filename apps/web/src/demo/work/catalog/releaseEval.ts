import { deliveryExtras } from '../delivery/models';
import type { WorkState } from '../state';
import { itemContributesToProduct, type WorkCtx } from './access';
import { getExtras, type Schema } from './model';

export interface EvaluatedItem {
  itemId: string;
  itemKey: string;
  itemTitle: string;
  itemVersion: number;
  projectId: string | null;
  projectName: string | null;
}

export interface EvaluatedFeature {
  featureId: string;
  featureName: string;
  featureStage: string;
}

export interface ReadinessEvaluation {
  blockers: Schema['ReleaseBlocker'][];
  scopeHash: string;
  items: EvaluatedItem[];
  features: EvaluatedFeature[];
}

const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function blocker(kind: string, itemId: string | null, message: string): Schema['ReleaseBlocker'] {
  return { kind, itemId, message };
}

/** Blockers of `item`: stored `blockedByIds` plus targets whose `blockingIds` name this item. */
export function blockerIdsOf(state: WorkState, itemId: string, direct: readonly string[]): string[] {
  const ids = new Set(direct);
  for (const other of state.items.values()) {
    if (other.blockingIds.includes(itemId)) ids.add(other.id);
  }
  return [...ids].sort(compareIds);
}

/** Mirrors `crates/achilles-tasks/src/catalog/release_confirm.rs::evaluate_readiness`. */
export function evaluateReadiness(
  wc: WorkCtx,
  release: Schema['ReleaseDetail'],
): ReadinessEvaluation {
  const { state, caller } = wc;
  const parts: unknown[] = [
    'scope',
    caller.orgId,
    caller.userId,
    release.id,
    release.version,
    release.name,
    release.ownerId,
    release.plannedOn ?? '',
    release.notes,
  ];
  const itemIds = [...release.itemIds].filter((id) => state.items.has(id)).sort(compareIds);
  const blockers: Schema['ReleaseBlocker'][] = [];
  if (itemIds.length === 0) {
    blockers.push(blocker('empty_scope', null, 'Add at least one work item before confirming the release.'));
  }
  const items: EvaluatedItem[] = [];
  const featureMap = new Map<string, EvaluatedFeature>();

  for (const itemId of itemIds) {
    const item = state.items.get(itemId)!;
    const project = item.projectId ? state.projects.get(item.projectId) : undefined;
    const projectName = project?.name ?? null;
    const projectState = project?.state ?? null;
    const projectVersion = project?.version ?? 0;
    parts.push(
      'item',
      item.id,
      item.version,
      item.key,
      item.title,
      item.category,
      item.projectId ?? '',
      projectVersion,
      projectState ?? '',
    );
    const readable = wc.acl.item(item.id);
    if (!readable) {
      if (blockers.some(row => row.kind === 'restricted_access')) continue;
      blockers.push(
        blocker('restricted_access', null, 'One or more release items are no longer accessible.'),
      );
      continue;
    }
    if (!itemContributesToProduct(state, item.id, release.productId)) {
      blockers.push(
        blocker('out_of_scope', item.id, 'This item no longer contributes to the release product.'),
      );
    }
    if (projectState === 'archived') {
      blockers.push(blocker('archived_project', item.id, 'This item belongs to an archived project.'));
    }
    if (item.typeKey === 'epic') {
      blockers.push(
        blocker('epic_not_allowed', item.id, 'Epics cannot be confirmed directly as release items.'),
      );
    }
    if (item.category !== 'done') {
      blockers.push(
        blocker('not_done', item.id, 'Complete this work item before confirming the release.'),
      );
    }
    const children = [...state.items.values()]
      .filter((child) => child.parentId === item.id)
      .sort((a, b) => compareIds(a.id, b.id));
    let hasOpenChild = false;
    for (const child of children) {
      parts.push('child', child.id, child.version, child.category);
      if (child.category !== 'done' && child.category !== 'declined') hasOpenChild = true;
    }
    if (hasOpenChild) {
      blockers.push(
        blocker(
          'open_child',
          item.id,
          'Finish or decline all child items before confirming the release.',
        ),
      );
    }
    const gates = [...deliveryExtras(state).approvalLinks.values()]
      .filter(link => link.itemId === item.id || children.some(child => child.id === link.itemId))
      .sort((a, b) => compareIds(a.id, b.id));
    for (const link of gates) {
      parts.push('approval', link.itemId, link.id, link.requestId, link.requestStepId, link.revision, link.status, link.version);
    }
    if (gates.some(link => link.status !== 'approved')) {
      blockers.push(blocker('blocked_approval', item.id, 'Resolve approval gates before confirming the release.'));
    }
    const blockerIds = blockerIdsOf(state, item.id, item.blockedByIds);
    let hasBlockedDependency = false;
    for (const blockerId of blockerIds) {
      const target = state.items.get(blockerId);
      if (!target) continue;
      parts.push('dep', target.id, target.version, target.category);
      if (target.category !== 'done') hasBlockedDependency = true;
    }
    if (hasBlockedDependency) {
      blockers.push(
        blocker(
          'blocked_dependency',
          item.id,
          'Resolve all blocking dependencies before confirming the release.',
        ),
      );
    }
    const featureIds = [...new Set(item.featureIds)].sort(compareIds);
    for (const featureId of featureIds) {
      const feature = state.features.get(featureId);
      if (!feature || feature.productId !== release.productId) continue;
      parts.push('feature', feature.id, feature.version, feature.name, feature.stage);
      if (!featureMap.has(feature.id)) {
        featureMap.set(feature.id, {
          featureId: feature.id,
          featureName: feature.name,
          featureStage: feature.stage,
        });
      }
      const decisionIds = feature.decisions.map((decision) => decision.id).sort(compareIds);
      for (const decisionId of decisionIds) parts.push('decision', decisionId);
    }
    items.push({
      itemId: item.id,
      itemKey: item.key,
      itemTitle: item.title,
      itemVersion: item.version,
      projectId: item.projectId ?? null,
      projectName,
    });
  }

  const extras = getExtras(state);
  const opportunities = [...extras.opportunities.values()]
    .filter(
      (record) =>
        record.productId === release.productId &&
        record.stage !== 'released' &&
        record.stage !== 'archived',
    )
    .sort((a, b) => compareIds(a.id, b.id));
  for (const record of opportunities) {
    parts.push('opp', record.id, record.version, record.stage);
    for (const itemId of [...record.requiredItemIds].sort(compareIds)) parts.push('oppItem', itemId);
  }

  return {
    blockers,
    scopeHash: JSON.stringify(parts),
    items,
    features: [...featureMap.values()].sort((a, b) => compareIds(a.featureId, b.featureId)),
  };
}
