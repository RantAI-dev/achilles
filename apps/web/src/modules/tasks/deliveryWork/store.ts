import { create } from 'zustand';
import { registerStoreReset } from '../../../store/resetRegistry';
import type {
  ItemMeta,
  PendingProjectUpdate,
  PendingTemplate,
  ProjectDeliveryState,
  TemplatePlan,
  TemplateTaskSpec,
} from './types';

export interface DeliveryStoreState {
  personas: Record<string, Record<string, ProjectDeliveryState>>;
  pendingTemplates: Record<string, Record<string, PendingTemplate>>;
  pendingUpdates: Record<string, PendingProjectUpdate[]>;
  setDelivery: (personaKey: string, projectId: string, value: ProjectDeliveryState) => void;
  setItemMeta: (
    personaKey: string,
    projectId: string,
    taskId: string,
    meta: ItemMeta,
    base?: ProjectDeliveryState
  ) => void;
  updateDelivery: (
    personaKey: string,
    projectId: string,
    base: ProjectDeliveryState,
    update: (current: ProjectDeliveryState) => ProjectDeliveryState
  ) => void;
  enqueueTemplate: (personaKey: string, projectId: string, plan: TemplatePlan) => void;
  recordTemplateTask: (
    personaKey: string,
    projectId: string,
    spec: TemplateTaskSpec,
    taskId: string,
    meta: ItemMeta
  ) => void;
  enqueueProjectUpdate: (
    personaKey: string,
    projectId: string,
    patch: PendingProjectUpdate['patch']
  ) => void;
  removeProjectUpdate: (personaKey: string, updateId: string) => void;
}

let updateCounter = 0;

function withPersonaDelivery(
  state: DeliveryStoreState,
  personaKey: string,
  projectId: string,
  value: ProjectDeliveryState
): DeliveryStoreState {
  return {
    ...state,
    personas: {
      ...state.personas,
      [personaKey]: {
        ...(state.personas[personaKey] ?? {}),
        [projectId]: value,
      },
    },
  };
}

export const useDeliveryStore = create<DeliveryStoreState>()((set, get) => ({
  personas: {},
  pendingTemplates: {},
  pendingUpdates: {},
  setDelivery: (personaKey, projectId, value) => {
    set((state) => withPersonaDelivery(state, personaKey, projectId, value));
  },
  setItemMeta: (personaKey, projectId, taskId, meta, base) => {
    set((state) => {
      const existing = state.personas[personaKey]?.[projectId] ?? base;
      if (!existing) return state;
      return withPersonaDelivery(state, personaKey, projectId, {
        ...existing,
        itemMeta: { ...existing.itemMeta, [taskId]: meta },
      });
    });
  },
  updateDelivery: (personaKey, projectId, base, update) => {
    set((state) => {
      const current = state.personas[personaKey]?.[projectId] ?? base;
      const next = update(current);
      if (next === current) return state;
      return withPersonaDelivery(state, personaKey, projectId, next);
    });
  },
  enqueueTemplate: (personaKey, projectId, plan) => {
    if (!plan.specs.length) return;
    set((state) => ({
      ...state,
      pendingTemplates: {
        ...state.pendingTemplates,
        [personaKey]: {
          ...(state.pendingTemplates[personaKey] ?? {}),
          [projectId]: { projectId, plan, createdIds: {} },
        },
      },
    }));
  },
  recordTemplateTask: (personaKey, projectId, spec, taskId, meta) => {
    const state = get();
    const pendingPersona = state.pendingTemplates[personaKey] ?? {};
    const pending = pendingPersona[projectId];
    if (!pending) return;
    const createdIds = { ...pending.createdIds, [spec.specId]: taskId };
    const baseDelivery: ProjectDeliveryState = {
      status: 'active',
      targetDate: spec.dueDate ?? new Date().toISOString().slice(0, 10),
      originalTargetDate: spec.dueDate ?? new Date().toISOString().slice(0, 10),
      targetChanges: [],
      budget: { currency: 'USD', budget: 0, spent: 0, committed: 0 },
      risks: [],
      milestones: [],
      outcome: {
        label: '',
        unit: 'count',
        baseline: 0,
        target: 1,
        actual: null,
        reviewDate: spec.dueDate ?? new Date().toISOString().slice(0, 10),
        source: '',
        learning: '',
        ownerId: '',
        observations: [],
      },
      handover: {
        status: 'none',
        receiverId: '',
        packageSummary: '',
        evidence: '',
        residualRiskAccepted: false,
        releaseConfirmed: false,
        history: [],
      },
      dependencies: {},
      approvals: {},
      itemMeta: {},
      history: [],
      scope: {},
    };
    const currentDelivery = state.personas[personaKey]?.[projectId] ?? baseDelivery;
    const approvals = { ...currentDelivery.approvals };
    if (pending.plan.approvalSpecIds.includes(spec.specId)) {
      approvals[taskId] = {
        status: 'pending',
        version: 1,
        reason: '',
        revisionNote: '',
        history: [],
      };
    }
    const nextDelivery: ProjectDeliveryState = {
      ...currentDelivery,
      itemMeta: { ...currentDelivery.itemMeta, [taskId]: meta },
      approvals,
    };

    const allCreated =
      pending.plan.specs.every((candidate) => Boolean(createdIds[candidate.specId]));
    let dependencies = { ...nextDelivery.dependencies };
    if (allCreated) {
      for (const [targetSpecId, depSpecIds] of Object.entries(pending.plan.dependencies)) {
        const targetId = createdIds[targetSpecId];
        if (!targetId) continue;
        dependencies[targetId] = depSpecIds
          .map((depSpecId) => createdIds[depSpecId])
          .filter((id): id is string => Boolean(id));
      }
    }
    const finalDelivery = { ...nextDelivery, dependencies };

    set((currentState) => {
      const nextPendingPersona = { ...(currentState.pendingTemplates[personaKey] ?? {}) };
      if (allCreated) {
        delete nextPendingPersona[projectId];
      } else {
        nextPendingPersona[projectId] = { ...pending, createdIds };
      }
      return {
        ...withPersonaDelivery(currentState, personaKey, projectId, finalDelivery),
        pendingTemplates: {
          ...currentState.pendingTemplates,
          [personaKey]: nextPendingPersona,
        },
      };
    });
  },
  enqueueProjectUpdate: (personaKey, projectId, patch) => {
    updateCounter += 1;
    const update: PendingProjectUpdate = {
      id: `pu-${Date.now().toString(36)}-${updateCounter}`,
      projectId,
      patch,
    };
    set((state) => ({
      ...state,
      pendingUpdates: {
        ...state.pendingUpdates,
        [personaKey]: [...(state.pendingUpdates[personaKey] ?? []), update],
      },
    }));
  },
  removeProjectUpdate: (personaKey, updateId) => {
    set((state) => ({
      ...state,
      pendingUpdates: {
        ...state.pendingUpdates,
        [personaKey]: (state.pendingUpdates[personaKey] ?? []).filter((u) => u.id !== updateId),
      },
    }));
  },
}));

registerStoreReset(() => {
  useDeliveryStore.setState({ personas: {}, pendingTemplates: {}, pendingUpdates: {} });
});

export function personaKeyFor(organizationId: string, userId: string): string {
  return `${organizationId}:${userId}`;
}
