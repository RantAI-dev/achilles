import type { TaskItem, UserProfile } from '../../../types/achilles';
import { deliverableIdsWithOpenChild, isDeliverableDone } from '../deliverableProgress';
import { payCommitment, validateBudgetInput, type BudgetInput } from './budget';
import { dateError, formatDate, isValidDate, maxIso, nowIso } from './dates';
import {
  activeDeliverables,
  asWorkItem,
  getApproval,
  isApprovalTask,
  isItemActive,
  isItemDone,
  itemKeyLabel,
  projectItems,
  publishDateOf,
} from './items';
import type {
  DeliveryHistoryEntry,
  HandoverState,
  ProjectDeliveryState,
} from './types';

let idCounter = 0;
export function makeId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter}`;
}

export function addHistory(
  delivery: ProjectDeliveryState,
  actorId: string,
  action: string,
  detail: string,
  at: string
): ProjectDeliveryState {
  const entry: DeliveryHistoryEntry = {
    id: makeId('hist'),
    at,
    actorId,
    action,
    detail,
  };
  return { ...delivery, history: [entry, ...delivery.history] };
}

export interface HandoverBlockersInput {
  projectId: string;
  allItems: TaskItem[];
  delivery: ProjectDeliveryState;
  hasLinkedProducts: boolean;
}

export function handoverBlockers(input: HandoverBlockersInput): string[] {
  const { projectId, allItems, delivery } = input;
  const blockers: string[] = [];
  const deliverables = activeDeliverables(allItems, projectId);
  if (deliverables.length === 0) {
    blockers.push('Add at least one deliverable before handover.');
  }
  const scoped = projectItems(allItems, projectId);
  const openParents = deliverableIdsWithOpenChild(
    scoped.map((item) => ({
      id: item.id,
      parentId: asWorkItem(item).parentId,
      isEpic: item.issueType === 'epic',
      active: isItemActive(item),
      done: isItemDone(item, delivery),
    })),
  );
  const open = deliverables.filter(
    (item) =>
      !isDeliverableDone(
        {
          id: item.id,
          parentId: asWorkItem(item).parentId,
          isEpic: false,
          active: true,
          done: isItemDone(item, delivery),
        },
        openParents,
      ),
  );
  if (open.length > 0) {
    blockers.push(
      `${open.length} deliverable${open.length === 1 ? '' : 's'} still open: ${open
        .map(itemKeyLabel)
        .slice(0, 5)
        .join(', ')}${open.length > 5 ? '…' : ''}.`
    );
  }
  const approvals = allItems
    .filter((item) => item.projectId === projectId && isApprovalTask(item, delivery))
    .map((item) => ({ item, approval: getApproval(item, delivery) }));
  const invalid = approvals.filter((entry) => entry.approval?.status !== 'approved');
  if (invalid.length > 0) {
    blockers.push(
      `Final approval decision is not valid: ${invalid
        .map((entry) => `${entry.item.title} (${(entry.approval?.status ?? 'pending').replace('_', ' ')})`)
        .join(', ')}.`
    );
  }
  const incompleteMilestones = delivery.milestones.filter((m) => m.required && !m.done);
  if (incompleteMilestones.length > 0) {
    blockers.push(
      `Complete required milestone${incompleteMilestones.length === 1 ? '' : 's'}: ${incompleteMilestones
        .map((m) => m.title)
        .join(', ')}.`
    );
  }
  return blockers;
}

export interface HandoverInput {
  receiverId: string;
  packageSummary: string;
  evidence?: string;
  residualRiskAccepted: boolean;
  releaseConfirmed: boolean;
  actorId: string;
  hasLinkedProducts: boolean;
  users?: UserProfile[];
  now?: string;
}

export interface HandoverSubmission {
  handover: HandoverState;
  delivery: ProjectDeliveryState;
}

export function hasResidualRisks(delivery: ProjectDeliveryState): boolean {
  return delivery.risks.some((risk) => !risk.resolved);
}

export function submitHandover(
  delivery: ProjectDeliveryState,
  barriers: string[],
  input: HandoverInput
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string } {
  if (delivery.status !== 'active') {
    return { ok: false, error: 'Only an active project can be handed over for review.' };
  }
  if (barriers.length) {
    return { ok: false, error: barriers.join(' ') };
  }
  const receiverId = input.receiverId.trim();
  if (!receiverId) return { ok: false, error: 'Choose a receiver for the handover.' };
  if (input.users) {
    const receiver = input.users.find((user) => user.id === receiverId);
    if (!receiver) return { ok: false, error: 'The chosen receiver is not available.' };
    if (receiver.orgRole === 'guest') {
      return { ok: false, error: 'The receiver must be an internal member.' };
    }
  }
  const summary = input.packageSummary.trim();
  if (!summary) return { ok: false, error: 'Describe the delivery package before submitting.' };
  if (summary.length > 500) return { ok: false, error: 'Keep the package summary under 500 characters.' };
  const evidence = (input.evidence ?? '').trim();
  if (evidence.length > 500) return { ok: false, error: 'Keep the evidence note under 500 characters.' };
  if (hasResidualRisks(delivery) && !input.residualRiskAccepted) {
    return { ok: false, error: 'The receiver must accept the residual risks in writing.' };
  }
  if (input.hasLinkedProducts && !input.releaseConfirmed) {
    return { ok: false, error: 'Confirm the product release separately before handover.' };
  }
  const at = input.now ?? nowIso();
  const nextHandover: HandoverState = {
    ...delivery.handover,
    status: 'submitted',
    receiverId,
    packageSummary: summary,
    evidence,
    residualRiskAccepted: input.residualRiskAccepted,
    releaseConfirmed: input.releaseConfirmed,
    submittedBy: input.actorId,
    submittedAt: at,
    decidedBy: undefined,
    decidedAt: undefined,
    history: [
      ...delivery.handover.history,
      { id: makeId('ho'), at, actorId: input.actorId, action: 'submitted', note: summary },
    ],
  };
  const next = addHistory(
    { ...delivery, handover: nextHandover },
    input.actorId,
    'Handover submitted',
    `Submitted to receiver for review.`,
    at
  );
  return { ok: true, value: next };
}

export function acceptHandover(
  delivery: ProjectDeliveryState,
  actorId: string,
  now = nowIso()
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string } {
  if (delivery.handover.status !== 'submitted') {
    return { ok: false, error: 'There is no submitted handover to accept.' };
  }
  if (actorId !== delivery.handover.receiverId) {
    return { ok: false, error: 'Only the designated receiver can accept this handover.' };
  }
  const nextHandover: HandoverState = {
    ...delivery.handover,
    status: 'accepted',
    decidedBy: actorId,
    decidedAt: now,
    resultSummary: delivery.handover.packageSummary,
    history: [
      ...delivery.handover.history,
      { id: makeId('ho'), at: now, actorId, action: 'accepted', note: delivery.handover.packageSummary },
    ],
  };
  const next = addHistory(
    { ...delivery, status: 'accepted', handover: nextHandover },
    actorId,
    'Handover accepted',
    'Project accepted and delivery locked.',
    now
  );
  return { ok: true, value: next };
}

export function returnHandover(
  delivery: ProjectDeliveryState,
  actorId: string,
  reason: string,
  now = nowIso()
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string } {
  if (delivery.handover.status !== 'submitted') {
    return { ok: false, error: 'There is no submitted handover to return.' };
  }
  if (actorId !== delivery.handover.receiverId) {
    return { ok: false, error: 'Only the designated receiver can return this handover.' };
  }
  const note = reason.trim();
  if (!note) return { ok: false, error: 'Enter a reason when returning the handover.' };
  if (note.length > 500) return { ok: false, error: 'Keep the return reason under 500 characters.' };
  const nextHandover: HandoverState = {
    ...delivery.handover,
    status: 'returned',
    decidedBy: actorId,
    decidedAt: now,
    history: [
      ...delivery.handover.history,
      { id: makeId('ho'), at: now, actorId, action: 'returned', note },
    ],
  };
  const next = addHistory(
    { ...delivery, handover: nextHandover },
    actorId,
    'Handover returned',
    note,
    now
  );
  return { ok: true, value: next };
}

export function archiveDelivery(
  delivery: ProjectDeliveryState,
  actorId: string,
  now = nowIso()
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string } {
  if (delivery.status !== 'accepted') {
    return { ok: false, error: 'Accept the project handover before archiving it.' };
  }
  const next = addHistory(
    { ...delivery, status: 'archived' },
    actorId,
    'Project archived',
    'Hidden from active portfolio; restore returns to Accepted.',
    now
  );
  return { ok: true, value: next };
}

export function restoreDelivery(
  delivery: ProjectDeliveryState,
  actorId: string,
  now = nowIso()
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string } {
  if (delivery.status !== 'archived') {
    return { ok: false, error: 'Only an archived project can be restored.' };
  }
  const next = addHistory(
    { ...delivery, status: 'accepted' },
    actorId,
    'Project restored',
    'Returned to Accepted.',
    now
  );
  return { ok: true, value: next };
}

export function reopenDelivery(
  delivery: ProjectDeliveryState,
  reason: string,
  actorId: string,
  now = nowIso()
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string } {
  if (delivery.status === 'archived') {
    return { ok: false, error: 'Restore the project before reopening it.' };
  }
  if (delivery.status !== 'accepted') {
    return { ok: false, error: 'Only an accepted project can be reopened.' };
  }
  const note = reason.trim();
  if (!note) return { ok: false, error: 'Enter a reason for reopening the project.' };
  if (note.length > 500) return { ok: false, error: 'Keep the reopen reason under 500 characters.' };
  const nextHandover: HandoverState = {
    ...delivery.handover,
    status: 'none',
    submittedBy: undefined,
    submittedAt: undefined,
    decidedBy: undefined,
    decidedAt: undefined,
    resultSummary: undefined,
    history: [
      ...delivery.handover.history,
      { id: makeId('ho'), at: now, actorId, action: 'reopened', note },
    ],
  };
  const next = addHistory(
    { ...delivery, status: 'active', handover: nextHandover },
    actorId,
    'Project reopened',
    note,
    now
  );
  return { ok: true, value: next };
}

export function changeTarget(
  delivery: ProjectDeliveryState,
  input: { newDate: string; reason: string; actorId: string; now?: string }
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string } {
  const dateErr = dateError(input.newDate, 'New target');
  if (dateErr) return { ok: false, error: dateErr };
  const reason = input.reason.trim();
  if (!reason) return { ok: false, error: 'Enter a reason for changing the target date.' };
  if (reason.length > 500) return { ok: false, error: 'Keep the target-change reason under 500 characters.' };
  if (input.newDate === delivery.targetDate) {
    return { ok: false, error: 'Choose a new target date that differs from the current target.' };
  }
  const at = input.now ?? nowIso();
  const next: ProjectDeliveryState = {
    ...delivery,
    targetDate: input.newDate,
    targetChanges: [
      {
        id: makeId('tc'),
        from: delivery.targetDate,
        to: input.newDate,
        reason,
        actorId: input.actorId,
        at,
      },
      ...delivery.targetChanges,
    ],
  };
  return {
    ok: true,
    value: addHistory(
      next,
      input.actorId,
      'Target changed',
      `${formatDate(delivery.targetDate)} → ${formatDate(input.newDate)}. ${reason}`,
      at
    ),
  };
}

export interface TargetImpact {
  items: Array<{ id: string; title: string; date: string }>;
  milestones: Array<{ id: string; title: string; date: string }>;
  publications: Array<{ id: string; title: string; date: string }>;
  dependencies: Array<{ id: string; title: string; date: string }>;
}

export function targetChangeImpact(
  projectId: string,
  allItems: TaskItem[],
  delivery: ProjectDeliveryState,
  newDate: string
): TargetImpact {
  if (!isValidDate(newDate)) return { items: [], milestones: [], publications: [], dependencies: [] };
  const scoped = allItems.filter((item) => item.projectId === projectId);
  const items: TargetImpact['items'] = [];
  const publications: TargetImpact['publications'] = [];
  const dependencies: TargetImpact['dependencies'] = [];
  for (const item of scoped) {
    const publish = publishDateOf(item, delivery);
    const end = maxIso(item.dueDate, publish);
    if (!isItemDone(item, delivery) && end && end > newDate) {
      items.push({ id: item.id, title: itemKeyLabel(item), date: end });
    }
    if (!isItemDone(item, delivery) && publish && publish > newDate) {
      publications.push({ id: item.id, title: itemKeyLabel(item), date: publish });
    }
    if (!isItemDone(item, delivery)) {
      const deps = delivery.dependencies[item.id] ?? [];
      for (const depId of deps) {
        const dep = scoped.find((candidate) => candidate.id === depId);
        if (!dep) continue;
        const depEnd = maxIso(dep.dueDate, publishDateOf(dep, delivery));
        if (depEnd && depEnd > newDate) {
          dependencies.push({
            id: item.id,
            title: `${itemKeyLabel(item)} depends on ${itemKeyLabel(dep)}`,
            date: depEnd,
          });
        }
      }
    }
  }
  const milestones = delivery.milestones
    .filter((milestone) => !milestone.done && milestone.date > newDate)
    .map((milestone) => ({ id: milestone.id, title: milestone.title, date: milestone.date }));
  return { items, milestones, publications, dependencies };
}

export function saveBudget(
  delivery: ProjectDeliveryState,
  input: BudgetInput,
  actorId: string,
  now = nowIso()
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string; errors?: Record<string, string> } {
  const result = validateBudgetInput(input);
  if (!result.ok) {
    const first = Object.values(result.errors)[0] ?? 'Check the budget values.';
    return { ok: false, error: first, errors: result.errors };
  }
  const next = addHistory(
    { ...delivery, budget: result.value },
    actorId,
    'Budget updated',
    `Currency ${result.value.currency}; approved, spent and committed updated.`,
    now
  );
  return { ok: true, value: next };
}

export function payCommittedAmount(
  delivery: ProjectDeliveryState,
  rawAmount: string,
  actorId: string,
  now = nowIso()
): { ok: true; value: ProjectDeliveryState } | { ok: false; error: string } {
  const paid = payCommitment(delivery.budget, rawAmount);
  if (!paid.ok) return { ok: false, error: paid.error };
  const next = addHistory(
    { ...delivery, budget: paid.value },
    actorId,
    'Commitment paid',
    'Reduced outstanding commitments and increased paid total in one transaction.',
    now
  );
  return { ok: true, value: next };
}
