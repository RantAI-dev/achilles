import type { FieldError } from '../../http';
import {
  deliveryExtras,
  denied,
  invalidField,
  isActiveMember,
  leadsAnyTeam,
  lookupProject,
  notFound,
  validPriority,
  type DeliveryContext,
  type RequestStepRow,
  type WorkRequestRow,
} from './shared';
import { isTeamLead, isTeamMemberOrLead, userCanReadProject } from './shared';
import { redactFeedbackAnswers } from './productFeedback';

type RequestStep = RequestStepRow;

export interface ApprovalInput {
  name: string;
  approverId: string | null;
  teamId: string | null;
}

export interface ServiceRequestInput {
  serviceId: string;
  formVersion: number | null;
  title: string;
  description: string | null;
  answers: unknown | null;
  projectId: string | null;
  destinationTeamId: string | null;
  priority: string | null;
  sourceKind: string | null;
  sourceId: string | null;
  approvers: ApprovalInput[] | null;
}

export function serviceSpec(serviceId: string): { mode: string; defaultStep: string | null } | null {
  switch (serviceId) {
    case 'work_request':
      return { mode: 'work_item', defaultStep: null };
    case 'purchase_equipment':
      return { mode: 'work_item', defaultStep: 'Finance approval' };
    case 'system_access':
      return { mode: 'work_item', defaultStep: 'Manager approval' };
    case 'time_off':
      return { mode: 'none', defaultStep: 'Manager approval' };
    case 'product_feedback':
      return { mode: 'none', defaultStep: null };
    case 'work_approval':
      return { mode: 'none', defaultStep: null };
    default:
      return null;
  }
}

export function sortedSteps(steps: readonly RequestStep[]): RequestStep[] {
  return [...steps].sort((a, b) => {
    if (a.revision !== b.revision) return a.revision - b.revision;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export function hydrateRequest(d: DeliveryContext, raw: WorkRequestRow): WorkRequestRow {
  const visibleProjectId =
    raw.projectId !== null && d.acl.project(raw.projectId, false) ? raw.projectId : null;
  let resultItemId: string | null = null;
  let resultItemKey: string | null = null;
  let hasResultAccess = false;
  if (raw.resultItemId !== null && d.acl.item(raw.resultItemId)) {
    const item = d.state.items.get(raw.resultItemId);
    if (item) {
      resultItemId = raw.resultItemId;
      resultItemKey = item.key;
      hasResultAccess = true;
    }
  }
  const fulfillment = deliveryExtras(d.state).fulfillments.get(raw.id);
  return {
    id: raw.id,
    requestNumber: raw.requestNumber,
    serviceId: raw.serviceId,
    formVersion: raw.formVersion,
    title: raw.title,
    description: raw.description,
    reporterId: raw.reporterId,
    projectId: visibleProjectId,
    destinationTeamId: raw.destinationTeamId,
    priority: raw.priority,
    answers:
      raw.serviceId === 'product_feedback'
        ? redactFeedbackAnswers(d, raw.answers)
        : raw.answers,
    sourceKind: raw.sourceKind,
    sourceId: raw.sourceId,
    decisionStatus: raw.decisionStatus,
    decisionReason: raw.decisionReason,
    reviewerId: raw.reviewerId,
    fulfillmentMode: raw.fulfillmentMode,
    fulfillmentStatus: raw.fulfillmentStatus,
    fulfillmentStepId: fulfillment?.fulfillmentStepId ?? null,
    resultItemId,
    resultItemKey,
    hasResultAccess,
    revision: raw.revision,
    version: raw.version,
    steps: sortedSteps((raw.steps ?? []) as RequestStep[]),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

export function findRequest(
  d: DeliveryContext,
  requestId: string
): { ok: true; raw: WorkRequestRow; steps: RequestStep[] } | { ok: false; response: Response } {
  const raw = d.state.requests.get(requestId) as WorkRequestRow | undefined;
  if (!raw) return { ok: false, response: notFound(d.ctx) };
  return { ok: true, raw, steps: (raw.steps ?? []) as RequestStep[] };
}

function workApprovalItemReadable(
  d: DeliveryContext,
  row: WorkRequestRow
): boolean {
  const links = [...deliveryExtras(d.state).approvalLinks.values()].filter(
    (link) => link.requestId === row.id
  );
  if (links.length === 0) return false;
  return links.every((link) => d.acl.item(link.itemId));
}

function canReadWorkApprovalRequest(
  d: DeliveryContext,
  row: WorkRequestRow,
  steps: readonly RequestStep[]
): boolean {
  if (!workApprovalItemReadable(d, row)) return false;
  const userId = d.caller.userId;
  if (row.reporterId === userId) return true;
  if (d.acl.guest) return false;
  if (row.projectId !== null) {
    if (!d.acl.project(row.projectId, false)) return false;
    if (d.acl.project(row.projectId, true)) return true;
    if (steps.some((step) => step.approverId === userId)) return true;
    return steps.some(
      (step) => step.teamId !== null && isTeamLead(d, step.teamId, userId)
    );
  }
  if (d.acl.admin || steps.some((step) => step.approverId === userId)) return true;
  return steps.some(
    (step) => step.teamId !== null && isTeamLead(d, step.teamId, userId)
  );
}

export function canReadRequest(
  d: DeliveryContext,
  row: WorkRequestRow,
  steps: readonly RequestStep[]
): boolean {
  if (row.serviceId === 'work_approval') {
    return canReadWorkApprovalRequest(d, row, steps);
  }
  const userId = d.caller.userId;
  if (row.reporterId === userId) return true;
  if (d.acl.guest) return false;
  if (row.serviceId === 'product_feedback') {
    const id = (row.answers as { productId?: unknown } | null)?.productId;
    if (typeof id !== 'string' || !d.acl.product(id, false)) return false;
  }
  if (row.projectId !== null) {
    if (!d.acl.project(row.projectId, false)) return false;
    if (d.acl.project(row.projectId, true)) return true;
    if (steps.some((step) => step.approverId === userId)) return true;
    if (
      row.destinationTeamId !== null &&
      isTeamMemberOrLead(d, row.destinationTeamId, userId)
    ) {
      return true;
    }
    return steps.some(
      (step) =>
        step.teamId !== null && isTeamMemberOrLead(d, step.teamId, userId)
    );
  }
  if (d.acl.admin || steps.some((step) => step.approverId === userId)) return true;
  if (row.destinationTeamId !== null) {
    if (isTeamMemberOrLead(d, row.destinationTeamId, userId)) return true;
  } else if (!d.state.teamDetachedRequests.has(row.id) && leadsAnyTeam(d, userId)) {
    return true;
  }
  return steps.some(
    (step) => step.teamId !== null && isTeamMemberOrLead(d, step.teamId, userId)
  );
}

export function canTriageRequest(
  d: DeliveryContext,
  row: WorkRequestRow,
  steps: readonly RequestStep[]
): boolean {
  if (!canReadRequest(d, row, steps)) return false;
  if (d.acl.guest) return false;
  if (row.projectId !== null) {
    if (!d.acl.project(row.projectId, false)) return false;
    return d.acl.project(row.projectId, true);
  }
  if (row.destinationTeamId !== null) {
    return (
      d.acl.admin || isTeamLead(d, row.destinationTeamId, d.caller.userId)
    );
  }
  return d.acl.admin || (!d.state.teamDetachedRequests.has(row.id) && leadsAnyTeam(d, d.caller.userId));
}

export function canDecideStep(
  d: DeliveryContext,
  row: WorkRequestRow,
  steps: readonly RequestStep[],
  step: RequestStep
): boolean {
  if (!canReadRequest(d, row, steps)) return false;
  if (row.reporterId === d.caller.userId || d.acl.guest) return false;
  if (row.projectId !== null && !d.acl.project(row.projectId, false)) return false;
  if (step.approverId !== null) return step.approverId === d.caller.userId;
  if (step.teamId !== null) {
    return (
      d.acl.admin || isTeamLead(d, step.teamId, d.caller.userId)
    );
  }
  return canTriageRequest(d, row, steps);
}

export function canFulfillRequest(
  d: DeliveryContext,
  row: WorkRequestRow,
  steps: readonly RequestStep[]
): boolean {
  if (!canReadRequest(d, row, steps)) return false;
  if (d.acl.guest) return false;
  const isApprover = steps.some((step) => step.approverId === d.caller.userId);
  if (row.projectId !== null) {
    if (!d.acl.project(row.projectId, false)) return false;
    return d.acl.project(row.projectId, true) || isApprover;
  }
  if (d.acl.admin || isApprover) return true;
  if (
    row.destinationTeamId !== null &&
    isTeamLead(d, row.destinationTeamId, d.caller.userId)
  ) {
    return true;
  }
  return row.destinationTeamId === null && !d.state.teamDetachedRequests.has(row.id) && leadsAnyTeam(d, d.caller.userId);
}

export function requireReadRequest(
  d: DeliveryContext,
  row: WorkRequestRow,
  steps: readonly RequestStep[]
): Response | null {
  return canReadRequest(d, row, steps) ? null : notFound(d.ctx);
}

export function requireTriageRequest(
  d: DeliveryContext,
  row: WorkRequestRow,
  steps: readonly RequestStep[]
): Response | null {
  if (!canReadRequest(d, row, steps)) return notFound(d.ctx);
  if (d.acl.guest) return denied(d.ctx);
  if (row.projectId !== null) {
    const project = lookupProject(d, row.projectId, false);
    if (!project.ok) return project.response;
    return project.value.isManager ? null : denied(d.ctx);
  }
  if (row.destinationTeamId !== null) {
    return d.acl.admin || isTeamLead(d, row.destinationTeamId, d.caller.userId)
      ? null
      : denied(d.ctx);
  }
  return d.acl.admin || (!d.state.teamDetachedRequests.has(row.id) && leadsAnyTeam(d, d.caller.userId)) ? null : denied(d.ctx);
}

export function requireDecideStep(
  d: DeliveryContext,
  row: WorkRequestRow,
  steps: readonly RequestStep[],
  step: RequestStep
): Response | null {
  if (!canReadRequest(d, row, steps)) return notFound(d.ctx);
  if (row.reporterId === d.caller.userId || d.acl.guest) return denied(d.ctx);
  if (row.projectId !== null) {
    const project = lookupProject(d, row.projectId, false);
    if (!project.ok) return project.response;
  }
  if (step.approverId !== null) {
    return step.approverId === d.caller.userId ? null : denied(d.ctx);
  }
  if (step.teamId !== null) {
    return d.acl.admin || isTeamLead(d, step.teamId, d.caller.userId)
      ? null
      : denied(d.ctx);
  }
  return requireTriageRequest(d, row, steps);
}

export function requireFulfillRequest(
  d: DeliveryContext,
  row: WorkRequestRow,
  steps: readonly RequestStep[]
): Response | null {
  if (!canReadRequest(d, row, steps)) return notFound(d.ctx);
  if (d.acl.guest) return denied(d.ctx);
  const isApprover = steps.some((step) => step.approverId === d.caller.userId);
  if (row.projectId !== null) {
    const project = lookupProject(d, row.projectId, false);
    if (!project.ok) return project.response;
    return project.value.isManager || isApprover ? null : denied(d.ctx);
  }
  if (d.acl.admin || isApprover) return null;
  if (
    row.destinationTeamId !== null &&
    isTeamLead(d, row.destinationTeamId, d.caller.userId)
  ) {
    return null;
  }
  return row.destinationTeamId === null && !d.state.teamDetachedRequests.has(row.id) && leadsAnyTeam(d, d.caller.userId) ? null : denied(d.ctx);
}

export function validateAssigneeForTarget(
  d: DeliveryContext,
  assigneeId: string,
  projectId: string | null
): Response | null {
  if (!isActiveMember(d, assigneeId)) {
    return invalidField(d.ctx, '/assigneeId');
  }
  if (
    projectId !== null &&
    !userCanReadProject(d, assigneeId, projectId)
  ) {
    return invalidField(d.ctx, '/assigneeId');
  }
  return null;
}

export function validatePriorityValue(
  d: DeliveryContext,
  priority: string
): Response | null {
  return validPriority(priority) ? null : invalidField(d.ctx, '/priority');
}

export function shapeApprovalList(
  obj: Record<string, unknown>,
  errors: FieldError[]
): ApprovalInput[] | null {
  if (obj.approvers === undefined || obj.approvers === null) return null;
  if (!Array.isArray(obj.approvers)) {
    errors.push({
      field: '/approvers',
      code: 'invalid_type',
      message: 'Must be an array of approval steps.',
    });
    return null;
  }
  const result: ApprovalInput[] = [];
  obj.approvers.forEach((entry, index) => {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      Array.isArray(entry)
    ) {
      errors.push({
        field: `/approvers/${index}`,
        code: 'invalid_type',
        message: 'Must be an approval step object.',
      });
      return;
    }
    const step = entry as Record<string, unknown>;
    for (const key of Object.keys(step)) {
      if (key !== 'name' && key !== 'approverId' && key !== 'teamId') {
        errors.push({
          field: `/approvers/${index}/${key}`,
          code: 'unknown_field',
          message: `Unknown field "${key}".`,
        });
      }
    }
    if (!('name' in step)) {
      errors.push({
        field: `/approvers/${index}/name`,
        code: 'required',
        message: 'This field is required.',
      });
    } else if (typeof step.name !== 'string') {
      errors.push({
        field: `/approvers/${index}/name`,
        code: 'invalid_type',
        message: 'Must be a string.',
      });
    }
    const readNullable = (key: string): string | null => {
      if (!(key in step) || step[key] === null) return null;
      if (typeof step[key] !== 'string') {
        errors.push({
          field: `/approvers/${index}/${key}`,
          code: 'invalid_type',
          message: 'Must be a string.',
        });
        return null;
      }
      return step[key] as string;
    };
    const approverId = readNullable('approverId');
    const teamId = readNullable('teamId');
    result.push({
      name: typeof step.name === 'string' ? step.name : '',
      approverId,
      teamId,
    });
  });
  return result;
}

export function requestReadable(d: DeliveryContext, requestId: string): boolean {
  const raw = d.state.requests.get(requestId) as WorkRequestRow | undefined;
  if (!raw) return false;
  return canReadRequest(d, raw, raw.steps ?? []);
}

export function replayRequest(d: DeliveryContext, saved: WorkRequestRow, raw: WorkRequestRow): WorkRequestRow {
  const live = hydrateRequest(d, raw);
  const visible = live.hasResultAccess && live.resultItemId === saved.resultItemId;
  return {
    ...saved,
    projectId: saved.projectId === live.projectId ? saved.projectId : null,
    resultItemId: visible ? saved.resultItemId : null,
    resultItemKey: visible ? saved.resultItemKey : null,
    hasResultAccess: visible && saved.hasResultAccess,
  };
}
