import { create } from 'zustand';
import { registerStoreReset } from '../../../store/resetRegistry';
import type { TaskItem, TaskProject, UserProfile } from '../../../types/achilles';
import type { WorkContext, WorkTeams } from '../workTeams/contract';
import type { FeatureInput, StageChangeContext } from './model/catalog';
import type { EvidenceInput, OpportunityInput } from './model/discovery';
import type { MetricInput, ObservationInput } from './model/insights';
import { bumpVersion } from './model/membership';
import type { ConfirmReleaseInput, ReleaseInput, ReleaseVisibility } from './model/release';
import type {
  FeatureStage,
  FollowUpRef,
  Opportunity,
  ProductKey,
  ProductMeta,
  ProductWorkspaceState,
  ProjectScope,
} from './model/types';
import { asProductKey, isProductKey, productIdOf } from './model/types';
import { catalogActions } from './storeCatalogActions';
import { deliveryActions } from './storeDeliveryActions';

export { workspaceKey } from './storeInternals';

interface ScopeCache {
  users: UserProfile[];
  items: TaskItem[];
  projects: TaskProject[];
}

export interface ProductWorkStore {
  revision: number;
  workspaces: Record<string, ProductWorkspaceState>;
  scopes: Record<string, ScopeCache>;
  reset: () => void;
  ensure: (
    viewerId: string,
    context: { key: ProductKey; name: string; canManage: boolean; archived: boolean },
    users: UserProfile[],
    items: TaskItem[],
    projects: TaskProject[]
  ) => void;
  ensureAll: (
    viewerId: string,
    contexts: WorkContext[],
    users: UserProfile[],
    items: TaskItem[],
    projects: TaskProject[]
  ) => void;
  saveArea: (
    viewerId: string,
    key: ProductKey,
    input: { id?: string; name: string },
    actorId: string,
    at: string
  ) => string | null;
  saveProductMeta: (
    viewerId: string,
    key: ProductKey,
    patch: Partial<ProductMeta>
  ) => void;
  saveFeature: (
    viewerId: string,
    key: ProductKey,
    input: FeatureInput,
    editingId: string | undefined,
    actorId: string,
    at: string,
    stageContext?: StageChangeContext
  ) => { error?: string; id?: string };
  changeFeatureStage: (
    viewerId: string,
    key: ProductKey,
    featureId: string,
    next: FeatureStage,
    context: StageChangeContext,
    actorId: string,
    at: string
  ) => string | null;
  addFeatureDocument: (
    viewerId: string,
    key: ProductKey,
    featureId: string,
    input: { title: string; reference: string; revision?: string },
    actorId: string,
    at: string
  ) => string | null;
  addFeatureDecision: (
    viewerId: string,
    key: ProductKey,
    featureId: string,
    input: { title: string; reason: string; supersedesId?: string },
    actorId: string,
    at: string
  ) => string | null;
  setItemLinks: (
    viewerId: string,
    allKeys: ProductKey[],
    itemId: string,
    directKeys: ProductKey[],
    featureIds: string[]
  ) => void;
  linkItemDirect: (viewerId: string, key: ProductKey, itemId: string) => void;
  setProjectScope: (
    viewerId: string,
    key: ProductKey,
    projectId: string,
    scope: ProjectScope
  ) => string | null;
  syncProjectScopes: (
    viewerId: string,
    key: ProductKey,
    linkedProjectIdsNext: string[]
  ) => void;
  createOpportunity: (
    viewerId: string,
    key: ProductKey,
    input: OpportunityInput,
    evidence: EvidenceInput | undefined,
    actorId: string,
    at: string
  ) => { error?: string; id?: string };
  editOpportunity: (
    viewerId: string,
    key: ProductKey,
    opportunityId: string,
    patch: Partial<Opportunity>,
    actorId: string,
    at: string
  ) => string | null;
  addEvidence: (
    viewerId: string,
    key: ProductKey,
    opportunityId: string,
    input: EvidenceInput,
    actorId: string,
    at: string
  ) => string | null;
  linkOpportunityItems: (
    viewerId: string,
    key: ProductKey,
    opportunityId: string,
    teams: WorkTeams,
    items: TaskItem[],
    selectedItemIds: string[],
    approveDirectLinks: boolean,
    actorId: string,
    at: string
  ) => string | null;
  planOpportunityProject: (
    viewerId: string,
    key: ProductKey,
    opportunityId: string,
    teams: WorkTeams,
    projectId: string,
    approveProjectLink: boolean,
    actorId: string,
    at: string
  ) => string | null;
  saveRelease: (
    viewerId: string,
    key: ProductKey,
    input: ReleaseInput,
    editingId: string | undefined,
    actorId: string,
    at: string,
    visibility: ReleaseVisibility
  ) => { error?: string; id?: string };
  confirmReleaseFor: (
    viewerId: string,
    key: ProductKey,
    releaseId: string,
    input: ConfirmReleaseInput
  ) => string | null;
  recordCorrection: (
    viewerId: string,
    key: ProductKey,
    releaseId: string,
    note: string,
    actorId: string,
    at: string
  ) => string | null;
  saveMetric: (
    viewerId: string,
    key: ProductKey,
    input: MetricInput
  ) => { error?: string; id?: string };
  addObservation: (
    viewerId: string,
    key: ProductKey,
    metricId: string,
    input: ObservationInput,
    recordedBy: string,
    recordedAt: string
  ) => string | null;
  createMetricFollowUp: (input: {
    viewerId: string;
    sourceKey: ProductKey;
    metricId: string;
    observationId: string;
    destinationKey: ProductKey | null;
    sourceTitle: string;
    sourceKind: string;
    learning: string;
    ownerId: string;
    teams: WorkTeams;
    createTask: (title: string, notes: string) => string;
    now: string;
  }) => { error?: string; ref?: FollowUpRef };
}

export const useProductWorkStore = create<ProductWorkStore>()((set, get) => ({
  revision: 0,
  workspaces: {},
  scopes: {},
  ...catalogActions(set, get),
  ...deliveryActions(set, get),
}));

registerStoreReset(() => {
  useProductWorkStore.getState().reset();
});

export function productContextsOf(teams: WorkTeams): WorkContext[] {
  return teams.contexts.filter((context) => isProductKey(context.key));
}

export function resolveProductKey(value: string): ProductKey {
  return asProductKey(value);
}

export function productNameFromContexts(teams: WorkTeams, key: ProductKey): string {
  return teams.contexts.find((context) => context.key === key)?.name ?? productIdOf(key);
}

export function taskVersionOf(workspace: ProductWorkspaceState | undefined, itemId: string): number {
  return workspace?.itemVersions[itemId] ?? 0;
}

export function bumpTaskVersion(
  state: ProductWorkspaceState,
  itemId: string
): ProductWorkspaceState {
  return { ...state, itemVersions: bumpVersion(state.itemVersions, itemId) };
}

export function allProductKeysFrom(teams: WorkTeams): ProductKey[] {
  return productContextsOf(teams)
    .map((context) => context.key)
    .filter((key): key is ProductKey => isProductKey(key));
}
