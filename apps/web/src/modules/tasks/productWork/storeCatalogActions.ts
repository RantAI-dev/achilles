import type { WorkContext } from '../workTeams/contract';
import {
  addFeatureDecision,
  addFeatureDocument,
  buildFeature,
  moveSubtreeToArea,
  nextAreaId,
  updateFeatureRecord,
  validateFeatureInput,
  validateStageChange,
} from './model/catalog';
import {
  setFeatureLinks,
  withDirectLink,
  withoutDirectLink,
} from './model/membership';
import { createSeedProductState } from './model/seed';
import type {
  Feature,
  ProductContextScope,
  ProductKey,
  ProductMeta,
  ProjectScope,
} from './model/types';
import { isProductKey } from './model/types';
import { newId, unique } from './model/util';
import type { ProductWorkStore } from './store';
import type { StoreGet, StoreSet } from './storeInternals';
import { nextRevision, updateWorkspace, workspaceKey } from './storeInternals';

export function catalogActions(
  set: StoreSet,
  get: StoreGet
): Pick<
  ProductWorkStore,
  | 'reset'
  | 'ensure'
  | 'ensureAll'
  | 'saveArea'
  | 'saveProductMeta'
  | 'saveFeature'
  | 'changeFeatureStage'
  | 'addFeatureDocument'
  | 'addFeatureDecision'
  | 'setItemLinks'
  | 'linkItemDirect'
  | 'setProjectScope'
  | 'syncProjectScopes'
> {
  return {
    reset: () => {
      set({ workspaces: {}, scopes: {}, revision: get().revision + 1 });
    },

    ensure: (viewerId, context, users, items, projects) => {
      const wsKey = workspaceKey(viewerId, context.key);
      const state = get();
      if (state.workspaces[wsKey]) {
        const previous = state.scopes[viewerId];
        if (
          previous &&
          previous.users === users &&
          previous.items === items &&
          previous.projects === projects
        ) {
          return;
        }
        set({ scopes: { ...state.scopes, [viewerId]: { users, items, projects } } });
        return;
      }
      const seedScope: ProductContextScope = {
        viewerId,
        context: {
          key: context.key,
          name: context.name,
          canManage: context.canManage,
          archived: context.archived,
        },
        users,
        items,
        projects,
      };
      set({
        workspaces: { ...state.workspaces, [wsKey]: createSeedProductState(seedScope) },
        scopes: { ...state.scopes, [viewerId]: { users, items, projects } },
        revision: nextRevision(state),
      });
    },

    ensureAll: (viewerId, contexts, users, items, projects) => {
      let changed = false;
      const workspaces = { ...get().workspaces };
      const productContexts = contexts.filter(
        (context): context is WorkContext & { key: ProductKey } => isProductKey(context.key)
      );
      for (const context of productContexts) {
        const wsKey = workspaceKey(viewerId, context.key);
        if (workspaces[wsKey]) continue;
        workspaces[wsKey] = createSeedProductState({
          viewerId,
          context: {
            key: context.key,
            name: context.name,
            canManage: context.canManage,
            archived: context.archived,
          },
          users,
          items,
          projects,
        });
        changed = true;
      }
      const state = get();
      const previous = state.scopes[viewerId];
      const scopeChanged =
        !previous ||
        previous.users !== users ||
        previous.items !== items ||
        previous.projects !== projects;
      if (!changed && !scopeChanged) return;
      set({
        workspaces,
        scopes: scopeChanged
          ? { ...state.scopes, [viewerId]: { users, items, projects } }
          : state.scopes,
        revision: changed ? nextRevision(state) : state.revision,
      });
    },

    saveArea: (viewerId, key, input, _actorId, _at) => {
      const name = input.name.trim();
      if (!name) return 'Enter an area name.';
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      if (!workspace) return 'Product not loaded.';
      if (
        workspace.areas.some(
          (area) =>
            area.id !== input.id && area.name.trim().toLowerCase() === name.toLowerCase()
        )
      ) {
        return 'This area already exists.';
      }
      const next = input.id
        ? {
            ...workspace,
            areas: workspace.areas.map((area) =>
              area.id === input.id ? { ...area, name } : area
            ),
          }
        : {
            ...workspace,
            areas: [...workspace.areas, { id: nextAreaId(workspace), name }],
          };
      set(updateWorkspace(state, viewerId, key, () => next));
      return null;
    },

    saveProductMeta: (viewerId, key, patch: Partial<ProductMeta>) => {
      const state = get();
      set(
        updateWorkspace(state, viewerId, key, (workspace) => ({
          ...workspace,
          meta: { ...workspace.meta, ...patch },
        }))
      );
    },

    saveFeature: (viewerId, key, input, editingId, actorId, at, stageContext) => {
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      if (!workspace) return { error: 'Product not loaded.' };
      const allFeatures = Object.entries(state.workspaces)
        .filter(([wsKey]) => wsKey.startsWith(`${viewerId}::`))
        .flatMap(([, ws]) => ws.features);
      const validation = validateFeatureInput(workspace, input, editingId, allFeatures);
      if (validation) return { error: validation };
      const existing = editingId
        ? workspace.features.find((feature) => feature.id === editingId)
        : undefined;
      if (editingId && !existing) return { error: 'Feature not found.' };
      if (existing && existing.stage !== input.stage) {
        const stageError = validateStageChange(workspace, existing, input.stage, {
          ...(stageContext ?? {}),
          allFeatures,
        });
        if (stageError) return { error: stageError };
      }
      if (!existing) {
        const feature = buildFeature(workspace, input, actorId, at);
        set(
          updateWorkspace(state, viewerId, key, (current) => ({
            ...current,
            features: [...current.features, feature],
          }))
        );
        return { id: feature.id };
      }
      const updated = updateFeatureRecord(
        existing,
        input,
        actorId,
        at,
        stageContext?.reason
      );
      let features: Feature[] = workspace.features.map((feature) =>
        feature.id === updated.id ? updated : feature
      );
      if (existing.areaId !== updated.areaId) {
        features = moveSubtreeToArea(features, updated.id, updated.areaId);
      }
      set(
        updateWorkspace(state, viewerId, key, (current) => ({ ...current, features }))
      );
      return { id: updated.id };
    },

    changeFeatureStage: (viewerId, key, featureId, nextStage, context, actorId, at) => {
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      if (!workspace) return 'Product not loaded.';
      const feature = workspace.features.find((entry) => entry.id === featureId);
      if (!feature) return 'Feature not found.';
      const allFeatures = Object.entries(state.workspaces)
        .filter(([wsKey]) => wsKey.startsWith(`${viewerId}::`))
        .flatMap(([, ws]) => ws.features);
      const error = validateStageChange(workspace, feature, nextStage, {
        ...context,
        allFeatures,
      });
      if (error) return error;
      const updated: Feature = {
        ...feature,
        stage: nextStage,
        effectiveDate: nextStage === 'Deprecated' ? context.effectiveDate : undefined,
        replacementId: nextStage === 'Deprecated' ? context.replacementId : undefined,
        migrationNote:
          nextStage === 'Deprecated' ? context.migrationNote?.trim() || undefined : undefined,
        audit: [
          {
            id: newId('aud'),
            at,
            actorId,
            text: `Stage ${feature.stage} → ${nextStage}${context.reason ? ` · ${context.reason.trim()}` : ''}`,
          },
          ...feature.audit,
        ],
      };
      set(
        updateWorkspace(state, viewerId, key, (current) => ({
          ...current,
          features: current.features.map((entry) =>
            entry.id === featureId ? updated : entry
          ),
        }))
      );
      return null;
    },

    addFeatureDocument: (viewerId, key, featureId, input, actorId, at) => {
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      const feature = workspace?.features.find((entry) => entry.id === featureId);
      if (!workspace || !feature) return 'Feature not found.';
      if (!input.title.trim() || !input.reference.trim()) return 'Add a title and reference.';
      const doc = addFeatureDocument(input, actorId, at);
      set(
        updateWorkspace(state, viewerId, key, (current) => ({
          ...current,
          features: current.features.map((entry) =>
            entry.id === featureId
              ? {
                  ...entry,
                  documents: [doc, ...entry.documents],
                  audit: [
                    { id: newId('aud'), at, actorId, text: `Added specification ${doc.title}` },
                    ...entry.audit,
                  ],
                }
              : entry
          ),
        }))
      );
      return null;
    },

    addFeatureDecision: (viewerId, key, featureId, input, actorId, at) => {
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      const feature = workspace?.features.find((entry) => entry.id === featureId);
      if (!workspace || !feature) return 'Feature not found.';
      if (!input.title.trim() || !input.reason.trim()) return 'Add a decision and reason.';
      const decision = addFeatureDecision(input, actorId, at);
      set(
        updateWorkspace(state, viewerId, key, (current) => ({
          ...current,
          features: current.features.map((entry) =>
            entry.id === featureId
              ? {
                  ...entry,
                  decisions: [decision, ...entry.decisions],
                  audit: [
                    { id: newId('aud'), at, actorId, text: `Recorded decision ${decision.title}` },
                    ...entry.audit,
                  ],
                }
              : entry
          ),
        }))
      );
      return null;
    },

    setItemLinks: (viewerId, allKeys, itemId, directKeys, featureIds) => {
      const state = get();
      const workspaces = { ...state.workspaces };
      let changed = false;
      for (const key of unique(allKeys)) {
        const wsKey = workspaceKey(viewerId, key);
        const workspace = workspaces[wsKey];
        if (!workspace) continue;
        let next = directKeys.includes(key)
          ? withDirectLink(workspace, itemId)
          : withoutDirectLink(workspace, itemId);
        const ownFeatures = featureIds.filter((id) =>
          next.features.some((feature) => feature.id === id)
        );
        next = setFeatureLinks(next, itemId, ownFeatures);
        if (next !== workspace) {
          workspaces[wsKey] = next;
          changed = true;
        }
      }
      if (changed) set({ workspaces, revision: nextRevision(state) });
    },

    linkItemDirect: (viewerId, key, itemId) => {
      const state = get();
      set(
        updateWorkspace(state, viewerId, key, (workspace) => withDirectLink(workspace, itemId))
      );
    },

    setProjectScope: (viewerId, key, projectId, scope: ProjectScope) => {
      if (scope.mode === 'selected' && !scope.itemIds.length) {
        return 'Select at least one item for this project scope.';
      }
      const state = get();
      set(
        updateWorkspace(state, viewerId, key, (workspace) => ({
          ...workspace,
          projectScopes: {
            ...workspace.projectScopes,
            [projectId]: {
              mode: scope.mode,
              itemIds: scope.mode === 'all' ? [] : unique(scope.itemIds),
            },
          },
        }))
      );
      return null;
    },

    syncProjectScopes: (viewerId, key, linkedProjectIdsNext) => {
      const state = get();
      const workspace = state.workspaces[workspaceKey(viewerId, key)];
      if (!workspace) return;
      const wanted = new Set(linkedProjectIdsNext);
      const nextScopes: Record<string, ProjectScope> = {};
      for (const [projectId, scope] of Object.entries(workspace.projectScopes)) {
        if (wanted.has(projectId)) nextScopes[projectId] = scope;
      }
      let changed =
        Object.keys(nextScopes).length !== Object.keys(workspace.projectScopes).length;
      for (const projectId of wanted) {
        if (!nextScopes[projectId]) {
          nextScopes[projectId] = { mode: 'all', itemIds: [] };
          changed = true;
        }
      }
      if (!changed) return;
      set(
        updateWorkspace(state, viewerId, key, (current) => ({
          ...current,
          projectScopes: nextScopes,
        }))
      );
    },
  };
}
