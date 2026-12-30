import { resolveAssetByCaller } from '../resources/source';
import type { WorkState } from '../state';
import {
  itemContributesToProduct,
  releaseSnapshotHasItem,
  type WorkCtx,
} from './access';
import {
  getExtras,
  type GoalRecord,
  type InitiativeRecord,
  type MetricRecord,
  type OpportunityRecord,
} from './model';
import type { Schema } from './model';

const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function sorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareIds);
}

export function featureSummary(feature: Schema['FeatureDetail']): Schema['FeatureSummary'] {
  return {
    id: feature.id,
    productId: feature.productId,
    areaId: feature.areaId,
    parentId: feature.parentId ?? null,
    ownerId: feature.ownerId,
    name: feature.name,
    description: feature.description,
    stage: feature.stage,
    stageReason: feature.stageReason,
    effectiveOn: feature.effectiveOn ?? null,
    migrationMessage: feature.migrationMessage,
    version: feature.version,
    createdAt: feature.createdAt,
    updatedAt: feature.updatedAt,
  };
}

export function hydrateFeature(wc: WorkCtx, feature: Schema['FeatureDetail']): Schema['FeatureDetail'] {
  const { state, acl } = wc;
  const subfeatureIds: string[] = [];
  const usedByIds: string[] = [];
  for (const other of state.features.values()) {
    if (other.parentId === feature.id && other.productId === feature.productId) {
      subfeatureIds.push(other.id);
    }
    if (other.dependencyIds.includes(feature.id)) {
      const targetProduct = state.products.get(other.productId);
      if (targetProduct && acl.product(other.productId, false)) usedByIds.push(other.id);
    }
  }
  const dependencyIds: string[] = [];
  for (const targetId of feature.dependencyIds) {
    const target = state.features.get(targetId);
    if (target && acl.product(target.productId, false)) dependencyIds.push(targetId);
  }
  const linkedWorkItemIds: string[] = [];
  for (const item of state.items.values()) {
    if (item.featureIds.includes(feature.id) && acl.item(item.id)) linkedWorkItemIds.push(item.id);
  }
  const docTitleCache = new Map<string, string | null>();
  const documents: Schema['FeatureDocument'][] = [];
  for (const doc of feature.documents) {
    let title = docTitleCache.get(doc.sourceId);
    if (title === undefined) {
      title = resolveAssetByCaller(wc.store, wc.caller, doc.sourceId)?.title ?? null;
      docTitleCache.set(doc.sourceId, title);
    }
    if (title !== null) documents.push({ ...doc, title });
  }
  documents.sort((a, b) => compareIds(a.id, b.id));
  const decisions = feature.decisions
    .map((decision) => ({
      ...decision,
      supersedesId: decision.supersedesId ?? null,
      isSuperseded: feature.decisions.some((other) => other.supersedesId === decision.id),
    }))
    .sort((a, b) => compareIds(a.id, b.id));
  return {
    id: feature.id,
    productId: feature.productId,
    areaId: feature.areaId,
    parentId: feature.parentId ?? null,
    ownerId: feature.ownerId,
    name: feature.name,
    description: feature.description,
    stage: feature.stage,
    stageReason: feature.stageReason,
    effectiveOn: feature.effectiveOn ?? null,
    migrationMessage: feature.migrationMessage,
    version: feature.version,
    createdAt: feature.createdAt,
    updatedAt: feature.updatedAt,
    subfeatureIds: subfeatureIds.sort(compareIds),
    dependencyIds: arraySorted(dependencyIds),
    usedByIds: arraySorted(usedByIds),
    linkedWorkItemIds: arraySorted(linkedWorkItemIds),
    documents,
    decisions,
  };
}

function arraySorted(values: string[]): string[] {
  return [...values].sort(compareIds);
}

function effectiveOpportunityStage(wc: WorkCtx, record: OpportunityRecord): string {
  if (record.stage !== 'in_delivery' && record.stage !== 'needs_relink') return record.stage;
  let lost = false;
  for (const itemId of record.requiredItemIds) {
    if (!wc.state.items.has(itemId)) continue;
    if (
      !itemContributesToProduct(wc.state, itemId, record.productId) &&
      !releaseSnapshotHasItem(wc.state, record.productId, itemId)
    ) {
      lost = true;
      break;
    }
  }
  return lost ? 'needs_relink' : 'in_delivery';
}

export function hydrateOpportunity(wc: WorkCtx, record: OpportunityRecord): Schema['Opportunity'] {
  const extras = getExtras(wc.state);
  const contributingReleaseIds: string[] = [];
  for (const release of wc.state.releases.values()) {
    if (release.snapshot?.opportunities.some((opp) => opp.opportunityId === record.id)) {
      contributingReleaseIds.push(release.id);
    }
  }
  let evidenceCount = 0;
  for (const evidence of extras.evidence.values()) {
    if (evidence.opportunityId === record.id) evidenceCount += 1;
  }
  return {
    id: record.id,
    productId: record.productId,
    ownerId: record.ownerId,
    problem: record.problem,
    evidenceContext: record.evidenceContext,
    sourceSummary: record.sourceSummary,
    priority: record.priority,
    horizon: record.horizon,
    stage: effectiveOpportunityStage(wc, record),
    stageReason: record.stageReason,
    rank: record.rank,
    resolvedReleaseId: record.resolvedReleaseId,
    sourceReleaseId: record.sourceReleaseId,
    evidenceCount,
    featureIds: arraySorted(record.featureIds),
    projectIds: arraySorted(
      record.projectIds.filter(
        (id) => wc.state.projects.has(id) && wc.acl.project(id, false),
      ),
    ),
    requiredItemIds: arraySorted(
      record.requiredItemIds.filter((id) => wc.state.items.has(id) && wc.acl.item(id)),
    ),
    contributingReleaseIds: arraySorted(contributingReleaseIds),
    version: record.version,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export interface MetricEvaluation {
  status: 'met' | 'missed' | 'pending';
  absoluteDelta: number | null;
  relativeProgressPercent: number | null;
  clampedProgressPercent: number | null;
}

/** Mirrors `crates/achilles-tasks/src/catalog/metrics.rs::evaluate_metric` (P04 / SYS-11). */
export function evaluateMetric(
  direction: string,
  baseline: number,
  target: number,
  latest: number | null,
): MetricEvaluation {
  if (latest === null) {
    return {
      status: 'pending',
      absoluteDelta: null,
      relativeProgressPercent: null,
      clampedProgressPercent: null,
    };
  }
  const met = direction === 'lower_is_better' ? latest <= target : latest >= target;
  const status: 'met' | 'missed' = met ? 'met' : 'missed';
  const absoluteDelta = latest - baseline;
  const denominator = target - baseline;
  if (Math.abs(denominator) < Number.EPSILON) {
    return {
      status,
      absoluteDelta,
      relativeProgressPercent: null,
      clampedProgressPercent: null,
    };
  }
  const raw = ((latest - baseline) / denominator) * 100;
  const clamped = Math.min(100, Math.max(0, raw));
  return {
    status,
    absoluteDelta,
    relativeProgressPercent: raw,
    clampedProgressPercent: clamped,
  };
}

export function latestObservation(
  state: WorkState,
  metricId: string,
): Schema['MetricObservation'] | null {
  const all = [...getExtras(state).observations.values()].filter((row) => row.metricId === metricId);
  const superseded = new Set(
    all.map((row) => row.supersedesId).filter((id): id is string => id !== null),
  );
  const rows = all.filter((row) => !superseded.has(row.id));
  rows.sort((a, b) => {
    if (a.observedOn !== b.observedOn) return a.observedOn < b.observedOn ? 1 : -1;
    if (a.recordedAt !== b.recordedAt) return a.recordedAt < b.recordedAt ? 1 : -1;
    return compareIds(b.id, a.id);
  });
  return rows[0] ?? null;
}

export function canReadGoal(wc: WorkCtx, goal: GoalRecord): boolean {
  if (wc.acl.guest) return false;
  if (goal.ownerId === wc.caller.userId) return true;
  if (goal.productIds.length === 0 && goal.projectIds.length === 0) return true;
  if (goal.productIds.some((id) => wc.acl.product(id, false))) return true;
  return goal.projectIds.some((id) => wc.acl.project(id, false));
}

export function canReadInitiative(wc: WorkCtx, initiative: InitiativeRecord): boolean {
  if (wc.acl.guest) return false;
  if (initiative.ownerId === wc.caller.userId) return true;
  if (
    initiative.goalIds.length === 0 &&
    initiative.productIds.length === 0 &&
    initiative.projectIds.length === 0
  ) {
    return true;
  }
  const extras = getExtras(wc.state);
  for (const goalId of initiative.goalIds) {
    const goal = extras.goals.get(goalId);
    if (goal && canReadGoal(wc, goal)) return true;
  }
  if (
    initiative.productIds.some(
      (id) => wc.state.products.has(id) && wc.acl.product(id, false),
    )
  ) {
    return true;
  }
  return initiative.projectIds.some(
    (id) => wc.state.projects.has(id) && wc.acl.project(id, false),
  );
}

function todayDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function keyResultStatus(wc: WorkCtx, krId: string, periodEnded: boolean): string {
  const { state } = wc;
  const extras = getExtras(state);
  const metrics = [...extras.metrics.values()].filter((metric) => metric.keyResultId === krId);
  if (metrics.length === 0) return 'pending';
  let allMet = true;
  let anyPending = false;
  let anyMissed = false;
  for (const metric of metrics) {
    const latest = latestObservation(state, metric.id);
    const status = evaluateMetric(metric.direction, metric.baseline, metric.target, latest?.value ?? null).status;
    if (status === 'pending') {
      allMet = false;
      anyPending = true;
    } else if (status !== 'met') {
      allMet = false;
      anyMissed = true;
    }
  }
  if (allMet) return 'met';
  if (periodEnded && anyMissed) return 'missed';
  if (anyPending) return 'pending';
  return 'missed';
}

export function hydrateGoal(wc: WorkCtx, goal: GoalRecord): Schema['GoalDetail'] {
  const periodEnded = goal.endsOn < todayDate();
  const keyResults = [...goal.keyResults]
    .sort((a, b) => compareIds(a.id, b.id))
    .map((kr) => ({
      id: kr.id,
      goalId: kr.goalId,
      title: kr.title,
      ownerId: kr.ownerId,
      outcomeStatus: keyResultStatus(wc, kr.id, periodEnded),
      version: kr.version,
    }));
  let allMet = keyResults.length > 0;
  let anyPending = false;
  let anyMissed = false;
  for (const kr of keyResults) {
    if (kr.outcomeStatus === 'pending') {
      allMet = false;
      anyPending = true;
    } else if (kr.outcomeStatus !== 'met') {
      allMet = false;
      anyMissed = true;
    }
  }
  const outcomeStatus =
    keyResults.length === 0
      ? 'pending'
      : allMet
        ? 'met'
        : periodEnded && anyMissed
          ? 'missed'
          : anyPending
            ? 'pending'
            : 'missed';
  return {
    id: goal.id,
    title: goal.title,
    description: goal.description,
    periodLabel: goal.periodLabel,
    startsOn: goal.startsOn,
    endsOn: goal.endsOn,
    ownerId: goal.ownerId,
    status: goal.status,
    outcomeStatus,
    keyResults,
    productIds: sorted(
      goal.productIds.filter((id) => wc.state.products.has(id) && wc.acl.product(id, false)),
    ),
    projectIds: sorted(
      goal.projectIds.filter((id) => wc.state.projects.has(id) && wc.acl.project(id, false)),
    ),
    version: goal.version,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
  };
}

export function hydrateInitiative(wc: WorkCtx, initiative: InitiativeRecord): Schema['InitiativeDetail'] {
  const extras = getExtras(wc.state);
  const goalIds: string[] = [];
  for (const goalId of initiative.goalIds) {
    const goal = extras.goals.get(goalId);
    if (goal && canReadGoal(wc, goal)) goalIds.push(goalId);
  }
  return {
    id: initiative.id,
    title: initiative.title,
    description: initiative.description,
    ownerId: initiative.ownerId,
    status: initiative.status,
    goalIds: sorted(goalIds),
    productIds: sorted(
      initiative.productIds.filter((id) => wc.state.products.has(id) && wc.acl.product(id, false)),
    ),
    projectIds: sorted(
      initiative.projectIds.filter((id) => wc.state.projects.has(id) && wc.acl.project(id, false)),
    ),
    version: initiative.version,
    createdAt: initiative.createdAt,
    updatedAt: initiative.updatedAt,
  };
}

export function canReadMetric(wc: WorkCtx, metric: MetricRecord): boolean {
  if (metric.featureId !== null) {
    const feature = wc.state.features.get(metric.featureId);
    if (!feature) return false;
    return wc.state.products.has(feature.productId) && wc.acl.product(feature.productId, false);
  }
  if (metric.projectId !== null) {
    return wc.state.projects.has(metric.projectId) && wc.acl.project(metric.projectId, false);
  }
  if (metric.keyResultId !== null) {
    const goal = findGoalForKeyResult(wc.state, metric.keyResultId);
    return goal !== undefined && canReadGoal(wc, goal);
  }
  return false;
}

export function findGoalForKeyResult(state: WorkState, keyResultId: string): GoalRecord | undefined {
  for (const goal of getExtras(state).goals.values()) {
    if (goal.keyResults.some((kr) => kr.id === keyResultId)) return goal;
  }
  return undefined;
}

export function canWriteMetricObservation(wc: WorkCtx, metric: MetricRecord): boolean {
  if (wc.acl.guest) return false;
  if (metric.keyResultId !== null) {
    const goal = findGoalForKeyResult(wc.state, metric.keyResultId);
    if (!goal || !canReadGoal(wc, goal)) return false;
    const keyResult = goal.keyResults.find((row) => row.id === metric.keyResultId);
    return (
      metric.ownerId === wc.caller.userId ||
      keyResult?.ownerId === wc.caller.userId ||
      goal.ownerId === wc.caller.userId ||
      wc.acl.admin
    );
  }
  if (metric.ownerId === wc.caller.userId) return true;
  if (metric.projectId !== null) {
    return (
      wc.state.projects.has(metric.projectId) && wc.acl.project(metric.projectId, true)
    );
  }
  if (metric.featureId !== null) {
    const feature = wc.state.features.get(metric.featureId);
    if (!feature) return false;
    return (
      feature.ownerId === wc.caller.userId ||
      (wc.state.products.has(feature.productId) && wc.acl.product(feature.productId, true))
    );
  }
  return false;
}

export function hydrateMetric(wc: WorkCtx, metric: MetricRecord): Schema['MetricDetail'] {
  const latest = latestObservation(wc.state, metric.id);
  const evaluation = evaluateMetric(
    metric.direction,
    metric.baseline,
    metric.target,
    latest?.value ?? null,
  );
  return {
    id: metric.id,
    name: metric.name,
    unit: metric.unit,
    direction: metric.direction,
    baseline: metric.baseline,
    target: metric.target,
    ownerId: metric.ownerId,
    windowLabel: metric.windowLabel,
    reviewOn: metric.reviewOn,
    sourceKind: metric.sourceKind,
    sourceRef: metric.sourceRef,
    featureId: metric.featureId,
    projectId: metric.projectId,
    keyResultId: metric.keyResultId,
    releaseId: metric.releaseId,
    status: evaluation.status,
    latestValue: latest ? latest.value : null,
    latestObservedOn: latest ? latest.observedOn : null,
    absoluteDelta: evaluation.absoluteDelta,
    relativeProgressPercent: evaluation.relativeProgressPercent,
    clampedProgressPercent: evaluation.clampedProgressPercent,
    version: metric.version,
    createdAt: metric.createdAt,
    updatedAt: metric.updatedAt,
  };
}

export function hydrateRelease(wc: WorkCtx, release: Schema['ReleaseDetail']): Schema['ReleaseDetail'] {
  if (release.status === 'released' && release.snapshot) {
    const frozen = release.snapshot;
    const items = frozen.items
      .filter((item) => wc.state.items.has(item.itemId) && wc.acl.item(item.itemId))
      .map((item) => ({ ...item }))
      .sort((a, b) => compareIds(a.itemId, b.itemId));
    const features = frozen.features
      .map((feature) => ({ ...feature }))
      .sort((a, b) => compareIds(a.featureId, b.featureId));
    const decisions = frozen.decisions
      .map((decision) => ({ ...decision }))
      .sort((a, b) => compareIds(a.decisionId, b.decisionId));
    const opportunities = frozen.opportunities
      .map((opportunity) => ({ ...opportunity }))
      .sort((a, b) => compareIds(a.opportunityId, b.opportunityId));
    return {
      id: release.id,
      productId: release.productId,
      name: release.name,
      ownerId: release.ownerId,
      plannedOn: release.plannedOn ?? null,
      releasedAt: release.releasedAt ?? null,
      notes: release.notes,
      status: release.status,
      correctsReleaseId: release.correctsReleaseId ?? null,
      version: release.version,
      itemIds: items.map((item) => item.itemId),
      featureIds: features.map((feature) => feature.featureId),
      snapshot: {
        productName: frozen.productName,
        releaseName: frozen.releaseName,
        leadId: frozen.leadId,
        plannedOn: frozen.plannedOn ?? null,
        releasedAt: frozen.releasedAt,
        notes: frozen.notes,
        releaseVersion: frozen.releaseVersion,
        confirmedBy: frozen.confirmedBy,
        items,
        features,
        decisions,
        opportunities,
      },
      createdAt: release.createdAt,
      updatedAt: release.updatedAt,
    };
  }
  const itemIds = release.itemIds
    .filter((id) => wc.state.items.has(id) && wc.acl.item(id))
    .sort(compareIds);
  const featureIds = new Set<string>();
  for (const itemId of itemIds) {
    const item = wc.state.items.get(itemId);
    if (!item) continue;
    for (const featureId of item.featureIds) {
      if (wc.state.features.get(featureId)?.productId === release.productId) featureIds.add(featureId);
    }
  }
  return {
    id: release.id,
    productId: release.productId,
    name: release.name,
    ownerId: release.ownerId,
    plannedOn: release.plannedOn ?? null,
    releasedAt: release.releasedAt ?? null,
    notes: release.notes,
    status: release.status,
    correctsReleaseId: release.correctsReleaseId ?? null,
    version: release.version,
    itemIds,
    featureIds: sorted(featureIds),
    snapshot: null,
    createdAt: release.createdAt,
    updatedAt: release.updatedAt,
  };
}
