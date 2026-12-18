import type { TaskItem } from '../../../types/achilles';
import type { WorkContext } from '../workTeams/contract';
import {
  addOpportunity,
  itemsNeedingDirectApproval,
  projectNeedsLinkApproval,
  recordEvidence,
  updateOpportunity,
  validateStageMove,
} from './model/discovery';
import type { EvidenceInput } from './model/discovery';
import type { MetricInput, ObservationInput } from './model/insights';
import {
  appendObservation,
  buildMetric,
  followUpKey,
  followUpTitle,
  validateMetricInput,
} from './model/insights';
import { linkedProjectIds, withDirectLink } from './model/membership';
import {
  confirmRelease,
  makeRelease,
  recordReleaseCorrection,
  updateReleaseRecord,
  validateReleaseInput,
} from './model/release';
import type { ConfirmReleaseInput, ReleaseInput, ReleaseVisibility } from './model/release';
import { createSeedProductState } from './model/seed';
import type {
  FollowUpRef,
  ProductKey,
} from './model/types';
import { isProductKey } from './model/types';
import { unique } from './model/util';
import type { ProductWorkStore } from './store';
import type { StoreGet, StoreSet } from './storeInternals';
import { nextRevision, updateWorkspace, workspaceKey } from './storeInternals';

export function deliveryActions(
  set: StoreSet,
  get: StoreGet
): Pick<
  ProductWorkStore,
  | 'createOpportunity'
  | 'editOpportunity'
  | 'addEvidence'
  | 'linkOpportunityItems'
  | 'planOpportunityProject'
  | 'saveRelease'
  | 'confirmReleaseFor'
  | 'recordCorrection'
  | 'saveMetric'
  | 'addObservation'
  | 'createMetricFollowUp'
> {
  return {
    createOpportunity: (viewerId, key, input, evidence, actorId, at) => {
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      if (!workspace) return { error: 'Product not loaded.' };
      const result = addOpportunity(workspace, input, actorId, at);
      if ('error' in result) return { error: result.error };
      let nextState = result.state;
      if (evidence) {
        nextState = recordEvidence(nextState, result.opportunity.id, evidence, actorId).state;
      }
      set(updateWorkspace(state, viewerId, key, () => nextState));
      return { id: result.opportunity.id };
    },

    editOpportunity: (viewerId, key, opportunityId, patch, actorId, at) => {
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      if (!workspace) return 'Product not loaded.';
      const existing = workspace.opportunities.find((entry) => entry.id === opportunityId);
      if (!existing) return 'Opportunity not found.';
      if (patch.stage && patch.stage !== existing.stage) {
        const moveError = validateStageMove(existing, patch.stage, patch.stageReason ?? '');
        if (moveError) return moveError;
      }
      const result = updateOpportunity(workspace, opportunityId, patch, actorId, at);
      if (result.error) return result.error;
      set(updateWorkspace(state, viewerId, key, () => result.state));
      return null;
    },

    addEvidence: (viewerId, key, opportunityId, input: EvidenceInput, actorId, _at) => {
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      if (!workspace) return 'Product not loaded.';
      if (!input.quote.trim() || !input.sender.trim()) return 'Add the quote and sender.';
      const result = recordEvidence(workspace, opportunityId, input, actorId);
      if (result.duplicate) return 'This evidence is already recorded.';
      if (!result.evidence) return 'Opportunity not found.';
      set(updateWorkspace(state, viewerId, key, () => result.state));
      return null;
    },

    linkOpportunityItems: (
      viewerId,
      key,
      opportunityId,
      teams,
      items,
      selectedItemIds,
      approveDirectLinks,
      actorId,
      at
    ) => {
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      if (!workspace) return 'Product not loaded.';
      const existing = workspace.opportunities.find((entry) => entry.id === opportunityId);
      if (!existing) return 'Opportunity not found.';
      const visibleById = new Map(items.map((item) => [item.id, item]));
      const hiddenIds = existing.itemIds.filter((id) => !visibleById.has(id));
      const selected = unique(selectedItemIds)
        .map((id) => visibleById.get(id))
        .filter((item): item is TaskItem => !!item);
      if (selected.length !== unique(selectedItemIds).length) {
        return 'Select visible work items only.';
      }
      const needing = itemsNeedingDirectApproval(workspace, teams, key, selected);
      if (needing.length && !approveDirectLinks) {
        return 'Approve adding a direct product link for work outside this product.';
      }
      let next = workspace;
      for (const itemId of needing) next = withDirectLink(next, itemId);
      const result = updateOpportunity(
        next,
        opportunityId,
        { itemIds: unique([...selected.map((item) => item.id), ...hiddenIds]) },
        actorId,
        at
      );
      if (result.error) return result.error;
      set(updateWorkspace(state, viewerId, key, () => result.state));
      return null;
    },

    planOpportunityProject: (
      viewerId,
      key,
      opportunityId,
      teams,
      projectId,
      approveProjectLink,
      actorId,
      at
    ) => {
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      if (!workspace) return 'Product not loaded.';
      const opportunity = workspace.opportunities.find((entry) => entry.id === opportunityId);
      if (!opportunity) return 'Opportunity not found.';
      const linked = linkedProjectIds(teams, key);
      if (projectNeedsLinkApproval(teams, key, projectId)) {
        if (!approveProjectLink) return 'Approve linking this project to the product.';
        const error = teams.updateProductProjects(key, unique([...linked, projectId]));
        if (error) return error;
      }
      const stagePatch =
        opportunity.stage === 'Deferred' || opportunity.stage === 'Archived'
          ? { stage: 'Now' as const, stageReason: 'Planned a project for this opportunity.' }
          : {};
      const result = updateOpportunity(
        workspace,
        opportunityId,
        { projectIds: unique([...opportunity.projectIds, projectId]), ...stagePatch },
        actorId,
        at
      );
      if (result.error) return result.error;
      const nextState = {
        ...result.state,
        projectScopes: result.state.projectScopes[projectId]
          ? result.state.projectScopes
          : {
              ...result.state.projectScopes,
              [projectId]: { mode: 'all' as const, itemIds: [] },
            },
      };
      set(updateWorkspace(state, viewerId, key, () => nextState));
      return null;
    },

    saveRelease: (viewerId, key, input: ReleaseInput, editingId, actorId, at, visibility: ReleaseVisibility) => {
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      if (!workspace) return { error: 'Product not loaded.' };
      const existing = editingId
        ? workspace.releases.find((release) => release.id === editingId)
        : undefined;
      if (editingId && !existing) return { error: 'Release not found.' };
      if (existing?.status === 'Released') return { error: 'This release is locked.' };
      const error = validateReleaseInput(workspace, input, visibility, editingId);
      if (error) return { error };
      if (!existing) {
        const release = makeRelease(workspace, input, actorId, at);
        set(
          updateWorkspace(state, viewerId, key, (current) => ({
            ...current,
            releases: [release, ...current.releases],
          }))
        );
        return { id: release.id };
      }
      const updated = updateReleaseRecord(existing, input, actorId, at);
      set(
        updateWorkspace(state, viewerId, key, (current) => ({
          ...current,
          releases: current.releases.map((release) =>
            release.id === existing.id ? updated : release
          ),
        }))
      );
      return { id: existing.id };
    },

    confirmReleaseFor: (
      viewerId,
      key,
      releaseId,
      input: ConfirmReleaseInput
    ) => {
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      if (!workspace) return 'Product not loaded.';
      const result = confirmRelease(workspace, releaseId, input);
      if (!result.ok) return result.error ?? 'Release could not be confirmed.';
      if (result.state !== workspace) {
        set(updateWorkspace(state, viewerId, key, () => result.state));
      }
      return null;
    },

    recordCorrection: (viewerId, key, releaseId, note, actorId, at) => {
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      if (!workspace) return 'Product not loaded.';
      const result = recordReleaseCorrection(workspace, releaseId, note, actorId, at);
      if (result.error) return result.error;
      set(updateWorkspace(state, viewerId, key, () => result.state));
      return null;
    },

    saveMetric: (viewerId, key, input: MetricInput) => {
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      if (!workspace) return { error: 'Product not loaded.' };
      const error = validateMetricInput(workspace, input);
      if (error) return { error };
      const metric = buildMetric(workspace, input);
      set(
        updateWorkspace(state, viewerId, key, (current) => ({
          ...current,
          metrics: [...current.metrics, metric],
        }))
      );
      return { id: metric.id };
    },

    addObservation: (
      viewerId,
      key,
      metricId,
      input: ObservationInput,
      recordedBy,
      recordedAt
    ) => {
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      if (!workspace) return 'Product not loaded.';
      const metric = workspace.metrics.find((entry) => entry.id === metricId);
      if (!metric) return 'Metric not found.';
      const result = appendObservation(metric, input, recordedBy, recordedAt);
      if (result.error) return result.error;
      set(
        updateWorkspace(state, viewerId, key, (current) => ({
          ...current,
          metrics: current.metrics.map((entry) =>
            entry.id === metricId ? result.metric : entry
          ),
        }))
      );
      return null;
    },

    createMetricFollowUp: (input) => {
      const state = get();
      const sourceWsKey = workspaceKey(input.viewerId, input.sourceKey);
      const source = state.workspaces[sourceWsKey];
      if (!source) return { error: 'Product not loaded.' };
      const key = followUpKey(input.observationId, input.destinationKey);
      const existing = source.followUps[key];
      if (existing) return { ref: existing };
      if (!input.destinationKey) {
        const taskId = input.createTask(
          followUpTitle(input.sourceTitle),
          `${input.learning}\nSource: ${input.sourceTitle} · ${input.sourceKind}`
        );
        const ref: FollowUpRef = { kind: 'task', id: taskId };
        set(
          updateWorkspace(state, input.viewerId, input.sourceKey, (current) => ({
            ...current,
            followUps: { ...current.followUps, [key]: ref },
          }))
        );
        return { ref };
      }
      const destKey = input.destinationKey;
      const destWsKey = workspaceKey(input.viewerId, destKey);
      let dest = state.workspaces[destWsKey];
      if (!dest) {
        const cache = state.scopes[input.viewerId];
        const context = input.teams.contexts.find(
          (entry): entry is WorkContext & { key: ProductKey } =>
            entry.key === destKey && isProductKey(entry.key)
        );
        if (!context || !cache) return { error: 'Destination product is not available.' };
        dest = createSeedProductState({
          viewerId: input.viewerId,
          context: {
            key: context.key,
            name: context.name,
            canManage: context.canManage,
            archived: context.archived,
          },
          users: cache.users,
          items: cache.items,
          projects: cache.projects,
        });
      }
      const metric = source.metrics.find((entry) => entry.id === input.metricId);
      const result = addOpportunity(
        dest,
        {
          title: followUpTitle(input.sourceTitle),
          problem: input.learning || `Follow-up from ${input.sourceTitle}.`,
          source: `${input.sourceTitle} · ${input.sourceKind}`,
          ownerId: input.ownerId,
          priority: 'Medium',
          stage: 'Next',
        },
        input.ownerId,
        input.now
      );
      if ('error' in result) return { error: result.error };
      let nextDest = result.state;
      nextDest = recordEvidence(
        nextDest,
        result.opportunity.id,
        {
          sourceKind: 'follow-up',
          sourceId: key,
          quote: input.learning || `Learning from ${input.sourceKind}.`,
          sender: input.sourceTitle,
          recordedAt: input.now,
        },
        input.ownerId
      ).state;
      if (metric?.projectId) {
        const destScopes = nextDest.projectScopes;
        nextDest = {
          ...nextDest,
          projectScopes: destScopes[metric.projectId]
            ? destScopes
            : { ...destScopes, [metric.projectId]: { mode: 'all', itemIds: [] } },
          opportunities: nextDest.opportunities.map((entry) =>
            entry.id === result.opportunity.id
              ? {
                  ...entry,
                  projectIds: [metric.projectId!],
                  featureIds: unique(
                    Object.values(nextDest.featureLinks)
                      .flat()
                      .filter((id) =>
                        nextDest.features.some(
                          (feature) => feature.id === id && feature.productKey === destKey
                        )
                      )
                  ),
                }
              : entry
          ),
        };
      }
      const ref: FollowUpRef = { kind: 'opportunity', id: result.opportunity.id };
      set({
        workspaces: {
          ...state.workspaces,
          [destWsKey]: nextDest,
          [sourceWsKey]: { ...source, followUps: { ...source.followUps, [key]: ref } },
        },
        revision: nextRevision(state),
      });
      return { ref };
    },
  };
}
