import type { TaskItem } from '../../../../types/achilles';
import type { ContextKey, WorkTeams } from '../../workTeams/contract';
import type {
  Evidence,
  Opportunity,
  OpportunityStage,
  Priority,
  ProductKey,
  ProductWorkspaceState,
} from './types';
import { OPPORTUNITY_STAGES, PRIORITIES } from './types';
import { hasMembershipReasons, reasonsForTask } from './membership';
import { newId, normalizeText, unique } from './util';

export interface EvidenceInput {
  sourceKind: string;
  sourceId: string;
  quote: string;
  sender: string;
  recordedAt: string;
}

export function evidenceKey(kind: string, sourceId: string): string {
  return `${normalizeText(kind)}::${sourceId.trim()}`;
}

export function recordEvidence(
  state: ProductWorkspaceState,
  opportunityId: string,
  input: EvidenceInput,
  actorId: string
): { state: ProductWorkspaceState; duplicate: boolean; evidence?: Evidence } {
  const opportunity = state.opportunities.find((entry) => entry.id === opportunityId);
  if (!opportunity) return { state, duplicate: false };
  const sourceKind = input.sourceKind.trim() || 'manual';
  const sourceId = input.sourceId.trim() || newId('manual');
  const key = evidenceKey(sourceKind, sourceId);
  if (
    opportunity.evidence.some(
      (entry) => evidenceKey(entry.sourceKind, entry.sourceId) === key
    )
  ) {
    return { state, duplicate: true };
  }
  const quote = input.quote.trim();
  const sender = input.sender.trim();
  if (!quote || !sender) return { state, duplicate: false };
  const evidence: Evidence = {
    id: newId('ev'),
    sourceKind,
    sourceId,
    quote,
    sender,
    recordedAt: input.recordedAt,
  };
  void actorId;
  return {
    duplicate: false,
    evidence,
    state: {
      ...state,
      opportunities: state.opportunities.map((entry) =>
        entry.id === opportunityId
          ? { ...entry, evidence: [...entry.evidence, evidence] }
          : entry
      ),
    },
  };
}

export function releasedItemIds(state: ProductWorkspaceState): Set<string> {
  const ids = new Set<string>();
  for (const release of state.releases) {
    if (release.status !== 'Released') continue;
    for (const itemId of release.snapshot?.itemIds ?? release.itemIds) ids.add(itemId);
  }
  return ids;
}

export type OpportunityDeliveryStatus = 'Released' | 'Needs relink' | 'In delivery' | OpportunityStage;

export function opportunityStatus(
  state: ProductWorkspaceState,
  opportunity: Opportunity,
  isMember: (itemId: string) => boolean
): OpportunityDeliveryStatus {
  if (opportunity.resolvedReleaseId) {
    const resolved = state.releases.find(
      (release) => release.id === opportunity.resolvedReleaseId && release.status === 'Released'
    );
    if (resolved) return 'Released';
  }
  if (opportunity.itemIds.length === 0) return opportunity.stage;
  const released = releasedItemIds(state);
  const lost = opportunity.itemIds.filter(
    (itemId) => !released.has(itemId) && !isMember(itemId)
  );
  if (lost.length) return 'Needs relink';
  return 'In delivery';
}

export function opportunityStatusFromTeams(
  state: ProductWorkspaceState,
  opportunity: Opportunity,
  teams: WorkTeams,
  items: TaskItem[],
  key: ContextKey
): OpportunityDeliveryStatus {
  const visibleById = new Map(items.map((item) => [item.id, item]));
  return opportunityStatus(state, opportunity, (itemId) => {
    const task = visibleById.get(itemId);
    if (!task) return false;
    const reasons = reasonsForTask(state, teams, key, task);
    return hasMembershipReasons(reasons);
  });
}

export function opportunityReleases(
  state: ProductWorkspaceState,
  opportunity: Opportunity
): ProductWorkspaceState['releases'] {
  return state.releases.filter((release) => {
    if (release.status !== 'Released') return false;
    if (release.snapshot?.feedback.some((entry) => entry.id === opportunity.id)) return true;
    const ids = release.snapshot?.itemIds ?? release.itemIds;
    return opportunity.itemIds.some((itemId) => ids.includes(itemId));
  });
}

export function partialDeliveries(
  state: ProductWorkspaceState,
  opportunity: Opportunity
): ProductWorkspaceState['releases'] {
  const shipped = state.releases.find(
    (release) => release.id === opportunity.resolvedReleaseId && release.status === 'Released'
  );
  return opportunityReleases(state, opportunity).filter((release) => release.id !== shipped?.id);
}

export interface OpportunityInput {
  title: string;
  problem: string;
  source: string;
  ownerId: string;
  priority: Priority;
  stage: OpportunityStage;
  targetDate?: string;
}

export function validateOpportunityInput(input: OpportunityInput): string | null {
  if (!input.title.trim()) return 'Enter the customer problem.';
  if (!input.problem.trim()) return 'Describe the evidence context.';
  if (!input.source.trim()) return 'Name the feedback source.';
  if (!input.ownerId) return 'Choose an opportunity owner.';
  if (!PRIORITIES.includes(input.priority)) return 'Choose a valid priority.';
  if (!OPPORTUNITY_STAGES.includes(input.stage)) return 'Choose a valid roadmap column.';
  return null;
}

export function validateStageMove(
  opportunity: Opportunity,
  nextStage: OpportunityStage,
  reason: string
): string | null {
  if (!OPPORTUNITY_STAGES.includes(nextStage)) return 'Choose a valid roadmap column.';
  if (opportunity.stage !== nextStage && !reason.trim()) {
    return 'Add a reason for changing the roadmap column.';
  }
  return null;
}

export function nextRank(
  state: ProductWorkspaceState,
  stage: OpportunityStage,
  ignoreId?: string
): number {
  const ranks = state.opportunities
    .filter((entry) => entry.stage === stage && entry.id !== ignoreId)
    .map((entry) => entry.rank);
  return ranks.length ? Math.max(...ranks) + 1 : 1;
}

export function visibleCandidateItems(
  items: TaskItem[],
  projects: { id: string; status?: string }[],
  selectedIds: string[] = []
): TaskItem[] {
  const visibleProjects = new Set(projects.map((project) => project.id));
  return items.filter((item) => {
    if (item.issueType === 'epic') return false;
    if (item.projectId && !visibleProjects.has(item.projectId)) return false;
    if (selectedIds.includes(item.id)) return true;
    return true;
  });
}

export function projectNeedsLinkApproval(
  teams: WorkTeams,
  key: ProductKey,
  projectId: string
): boolean {
  const linked = teams.productProjects?.(key) ?? [];
  return !linked.some((entry) => entry === projectId || entry === `project:${projectId}`);
}

export function itemsNeedingDirectApproval(
  state: ProductWorkspaceState,
  teams: WorkTeams,
  key: ProductKey,
  selectedItems: TaskItem[]
): string[] {
  return unique(
    selectedItems
      .filter((task) => {
        const reasons = reasonsForTask(state, teams, key, task);
        return !hasMembershipReasons(reasons);
      })
      .map((task) => task.id)
  );
}

export function addOpportunity(
  state: ProductWorkspaceState,
  input: OpportunityInput,
  actorId: string,
  at: string,
  nowStage: OpportunityStage = input.stage
): { state: ProductWorkspaceState; opportunity: Opportunity } | { state: ProductWorkspaceState; error: string } {
  const error = validateOpportunityInput(input);
  if (error) return { state, error };
  const opportunity: Opportunity = {
    id: newId('fb'),
    productKey: state.productKey,
    title: input.title.trim(),
    problem: input.problem.trim(),
    source: input.source.trim(),
    ownerId: input.ownerId,
    priority: input.priority,
    stage: nowStage,
    rank: nextRank(state, nowStage),
    targetDate: input.targetDate,
    stageReason: '',
    featureIds: [],
    itemIds: [],
    projectIds: [],
    evidence: [],
    createdAt: at,
  };
  void actorId;
  return {
    state: { ...state, opportunities: [opportunity, ...state.opportunities] },
    opportunity,
  };
}

export function updateOpportunity(
  state: ProductWorkspaceState,
  opportunityId: string,
  patch: Partial<Opportunity>,
  actorId: string,
  at: string
): { state: ProductWorkspaceState; error?: string } {
  const existing = state.opportunities.find((entry) => entry.id === opportunityId);
  if (!existing) return { state, error: 'Opportunity not found.' };
  if (patch.stage !== undefined && patch.stage !== existing.stage) {
    const moveError = validateStageMove(existing, patch.stage, patch.stageReason ?? '');
    if (moveError) return { state, error: moveError };
  }
  const next: Opportunity = {
    ...existing,
    ...patch,
    featureIds: unique(
      (patch.featureIds ?? existing.featureIds).filter((id) =>
        state.features.some((feature) => feature.id === id)
      )
    ),
    itemIds: unique(patch.itemIds ?? existing.itemIds),
    projectIds: unique(patch.projectIds ?? existing.projectIds),
    rank: patch.stage && patch.stage !== existing.stage
      ? nextRank(state, patch.stage, opportunityId)
      : (patch.rank ?? existing.rank),
    stageReason: patch.stageReason ?? existing.stageReason,
  };
  void actorId;
  void at;
  return {
    state: {
      ...state,
      opportunities: state.opportunities.map((entry) =>
        entry.id === opportunityId ? next : entry
      ),
    },
  };
}

export function sortedRoadmap(
  state: ProductWorkspaceState,
  statusOf: (opportunity: Opportunity) => string
): Record<OpportunityStage, Opportunity[]> {
  const lanes: Record<OpportunityStage, Opportunity[]> = {
    Now: [],
    Next: [],
    Later: [],
    Deferred: [],
    Archived: [],
  };
  const sorted = [...state.opportunities].sort(
    (a, b) => a.rank - b.rank || a.createdAt.localeCompare(b.createdAt)
  );
  for (const opportunity of sorted) {
    if (statusOf(opportunity) === 'Released') continue;
    lanes[opportunity.stage].push(opportunity);
  }
  return lanes;
}
