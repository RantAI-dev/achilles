import { jsonResponse, readJsonObject } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import {
  audit,
  conflict,
  deliveryExtras,
  invalidBody,
  invalidField,
  itemAccess,
  lookupProject,
  lookupReceipt,
  newId,
  notFound,
  nowIso,
  parseIdValue,
  parseOptionalInputId,
  requireIdempotencyKey,
  saveReceipt,
  teamExists,
  trimmedText,
  validPriority,
  withDeliveryContext,
  type FulfillmentRecord,
  type RequestStepRow,
  type WorkRequestRow,
} from './shared';
import {
  findRequest,
  hydrateRequest,
  replayRequest,
  requireDecideStep,
  requireTriageRequest,
  validateAssigneeForTarget,
} from './requestState';
import {
  parseDecideServiceRequest,
  parseDecideWorkRequest,
} from './decisionInputs';
import { createFulfillmentItem } from './requestFulfillment';
import { projectRequestDecision } from './approvals';

export function handleDecideWorkRequest(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseDecideWorkRequest(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const idParsed = parseIdValue(ctx, ctx.params.requestId ?? '', 'requestId');
    if (!idParsed.ok) return idParsed.response;
    const keyResult = requireIdempotencyKey(ctx);
    if (!keyResult.ok) return keyResult.response;
    const input = shape.value;
    const found = findRequest(d, idParsed.value);
    if (!found.ok) return found.response;
    const authError = requireTriageRequest(d, found.raw, found.steps);
    if (authError) return authError;
    const route = `/work-requests/${idParsed.value}/decide`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, input);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      return jsonResponse(replayRequest(d, replay.receipt.response as WorkRequestRow, found.raw), 200, ctx.requestId);
    }
    const row = found.raw;
    if (
      row.serviceId !== 'work_request' ||
      row.decisionStatus !== 'pending' ||
      row.version !== input.expectedVersion
    ) {
      return conflict(ctx);
    }
    const now = nowIso();
    let updated: WorkRequestRow;
    switch (input.decision) {
      case 'accept': {
        if (input.assigneeId === null) return invalidField(ctx, '/assigneeId');
        const assignee = parseIdValue(ctx, input.assigneeId, '/assigneeId');
        if (!assignee.ok) return assignee.response;
        const inputProject = parseOptionalInputId(ctx, input.projectId, '/projectId');
        if (!inputProject.ok) return inputProject.response;
        const targetProject = inputProject.value ?? row.projectId;
        const inputTeam = parseOptionalInputId(
          ctx,
          input.destinationTeamId,
          '/destinationTeamId'
        );
        if (!inputTeam.ok) return inputTeam.response;
        const targetTeam = inputTeam.value ?? row.destinationTeamId;
        const targetPriority = input.priority ?? row.priority;
        if (input.priority !== null && !validPriority(input.priority)) {
          return invalidField(ctx, '/priority');
        }
        if (targetProject !== null) {
          const project = lookupProject(d, targetProject, true);
          if (!project.ok) return project.response;
        }
        if (targetTeam !== null && !teamExists(d, targetTeam)) {
          return notFound(ctx);
        }
        const assigneeError = validateAssigneeForTarget(
          d,
          assignee.value,
          targetProject
        );
        if (assigneeError) return assigneeError;
        let reason: string | null = null;
        if (input.reason !== null) {
          reason = trimmedText(input.reason, 1, 500);
          if (reason === null) return invalidField(ctx, '/reason');
        }
        const item = createFulfillmentItem(
          d,
          row,
          assignee.value,
          targetProject,
          targetTeam,
          targetPriority
        );
        const fulfillment: FulfillmentRecord = {
          id: newId(),
          fulfillmentStepId: newId(),
          status: 'in_progress',
          resultItemId: item.id,
          fulfilledBy: d.caller.userId,
          fulfilledAt: now,
          resolvedBy: null,
          resolvedAt: null,
          note: '',
        };
        deliveryExtras(d.state).fulfillments.set(row.id, fulfillment);
        updated = {
          ...row,
          projectId: targetProject,
          destinationTeamId: targetTeam,
          priority: targetPriority,
          decisionStatus: 'approved',
          decisionReason: reason,
          reviewerId: d.caller.userId,
          fulfillmentStatus: 'in_progress',
          resultItemId: item.id,
          version: row.version + 1,
          updatedAt: now,
        };
        audit(d, 'work.request_accepted', 'work_request', row.id, {
          resultItemId: item.id,
          reporterId: row.reporterId,
        });
        break;
      }
      case 'decline': {
        const reason = trimmedText(input.reason ?? '', 1, 500);
        if (reason === null) return invalidField(ctx, '/reason');
        updated = {
          ...row,
          decisionStatus: 'declined',
          decisionReason: reason,
          reviewerId: d.caller.userId,
          fulfillmentStatus: 'cancelled',
          version: row.version + 1,
          updatedAt: now,
        };
        audit(d, 'work.request_declined', 'work_request', row.id);
        break;
      }
      case 'duplicate': {
        if (input.duplicateOfId === null) {
          return invalidField(ctx, '/duplicateOfId');
        }
        const duplicate = parseIdValue(
          ctx,
          input.duplicateOfId,
          '/duplicateOfId'
        );
        if (!duplicate.ok) return duplicate.response;
        const access = itemAccess(d, duplicate.value, false);
        if (!access.ok) return access.response;
        let reason: string | null = null;
        if (input.reason !== null) {
          reason = trimmedText(input.reason, 1, 500);
          if (reason === null) return invalidField(ctx, '/reason');
        }
        updated = {
          ...row,
          decisionStatus: 'duplicate',
          decisionReason: reason,
          reviewerId: d.caller.userId,
          fulfillmentStatus: 'resolved',
          resultItemId: duplicate.value,
          version: row.version + 1,
          updatedAt: now,
        };
        audit(d, 'work.request_marked_duplicate', 'work_request', row.id, {
          duplicateOfId: duplicate.value,
        });
        break;
      }
      case 'reroute': {
        const reason = trimmedText(input.reason ?? '', 1, 500);
        if (reason === null) return invalidField(ctx, '/reason');
        const inputProject = parseOptionalInputId(ctx, input.projectId, '/projectId');
        if (!inputProject.ok) return inputProject.response;
        const inputTeam = parseOptionalInputId(
          ctx,
          input.destinationTeamId,
          '/destinationTeamId'
        );
        if (!inputTeam.ok) return inputTeam.response;
        if (inputProject.value === null && inputTeam.value === null) {
          return invalidField(ctx, '/destinationTeamId');
        }
        if (inputProject.value !== null) {
          const project = lookupProject(d, inputProject.value, false);
          if (!project.ok) return project.response;
          if ((project.value.project.state ?? 'active') !== 'active') {
            return conflict(ctx);
          }
        }
        if (inputTeam.value !== null && !teamExists(d, inputTeam.value)) {
          return notFound(ctx);
        }
        updated = {
          ...row,
          projectId: inputProject.value,
          destinationTeamId: inputTeam.value,
          decisionReason: reason,
          version: row.version + 1,
          updatedAt: now,
        };
        audit(d, 'work.request_rerouted', 'work_request', row.id);
        break;
      }
      default:
        return invalidField(ctx, '/decision');
    }
    d.state.requests.set(row.id, updated);
    if (updated.destinationTeamId !== null) d.state.teamDetachedRequests.delete(row.id);
    const result = hydrateRequest(d, updated);
    saveReceipt(d, 'POST', route, keyResult.key, input, 200, result);
    return jsonResponse(result, 200, ctx.requestId);
  });
}

export function handleDecideRequest(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseDecideServiceRequest(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const idParsed = parseIdValue(ctx, ctx.params.requestId ?? '', 'requestId');
    if (!idParsed.ok) return idParsed.response;
    const keyResult = requireIdempotencyKey(ctx);
    if (!keyResult.ok) return keyResult.response;
    const input = shape.value;
    const stepParsed = parseIdValue(ctx, input.stepId, '/stepId');
    if (!stepParsed.ok) return stepParsed.response;
    const found = findRequest(d, idParsed.value);
    if (!found.ok) return found.response;
    const step = found.steps.find((candidate) => candidate.id === stepParsed.value);
    if (!step) return notFound(ctx);
    const authError = requireDecideStep(d, found.raw, found.steps, step);
    if (authError) return authError;
    const route = `/requests/${idParsed.value}/decisions`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, input);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      return jsonResponse(replayRequest(d, replay.receipt.response as WorkRequestRow, found.raw), 200, ctx.requestId);
    }
    const row = found.raw;
    if (
      row.decisionStatus !== 'pending' ||
      row.version !== input.expectedVersion ||
      step.revision !== row.revision ||
      step.status !== 'pending'
    ) {
      return conflict(ctx);
    }
    const now = nowIso();
    let updatedSteps: RequestStepRow[];
    let updated: WorkRequestRow;
    switch (input.decision) {
      case 'approve': {
        let reason: string | null = null;
        if (input.reason !== null) {
          reason = trimmedText(input.reason, 1, 500);
          if (reason === null) return invalidField(ctx, '/reason');
        }
        updatedSteps = found.steps.map((candidate) =>
          candidate.id === step.id
            ? {
                ...candidate,
                status: 'approved',
                decidedBy: d.caller.userId,
                decidedAt: now,
                reason,
              }
            : candidate
        );
        const remaining = updatedSteps.filter(
          (candidate) =>
            candidate.revision === row.revision &&
            candidate.status !== 'approved'
        ).length;
        let nextDecision = 'pending';
        let nextFulfillment = 'not_started';
        if (remaining === 0) {
          if (row.fulfillmentMode === 'none') {
            nextDecision = 'approved';
            nextFulfillment = 'resolved';
          } else {
            const extras = deliveryExtras(d.state);
            if (!extras.fulfillments.has(row.id)) {
              extras.fulfillments.set(row.id, {
                id: newId(),
                fulfillmentStepId: newId(),
                status: 'pending',
                resultItemId: null,
                fulfilledBy: null,
                fulfilledAt: null,
                resolvedBy: null,
                resolvedAt: null,
                note: '',
              });
            }
            nextDecision = 'approved';
            nextFulfillment = 'pending';
          }
        }
        updated = {
          ...row,
          steps: updatedSteps,
          decisionStatus: nextDecision,
          decisionReason: reason ?? row.decisionReason,
          reviewerId: d.caller.userId,
          fulfillmentStatus: nextFulfillment,
          version: row.version + 1,
          updatedAt: now,
        };
        audit(d, 'work.request_step_approved', 'work_request', row.id, {
          stepId: step.id,
          decisionStatus: nextDecision,
          fulfillmentStatus: nextFulfillment,
        });
        break;
      }
      case 'decline': {
        const reason = trimmedText(input.reason ?? '', 1, 500);
        if (reason === null) return invalidField(ctx, '/reason');
        updatedSteps = found.steps.map((candidate) =>
          candidate.id === step.id
            ? {
                ...candidate,
                status: 'declined',
                decidedBy: d.caller.userId,
                decidedAt: now,
                reason,
              }
            : candidate
        );
        updated = {
          ...row,
          steps: updatedSteps,
          decisionStatus: 'declined',
          decisionReason: reason,
          reviewerId: d.caller.userId,
          fulfillmentStatus: 'cancelled',
          version: row.version + 1,
          updatedAt: now,
        };
        audit(d, 'work.request_step_declined', 'work_request', row.id, {
          stepId: step.id,
        });
        break;
      }
      case 'request_changes': {
        const reason = trimmedText(input.reason ?? '', 1, 500);
        if (reason === null) return invalidField(ctx, '/reason');
        updatedSteps = found.steps.map((candidate) =>
          candidate.id === step.id
            ? {
                ...candidate,
                status: 'changes_requested',
                decidedBy: d.caller.userId,
                decidedAt: now,
                reason,
              }
            : candidate
        );
        updated = {
          ...row,
          steps: updatedSteps,
          decisionStatus: 'changes_requested',
          decisionReason: reason,
          reviewerId: d.caller.userId,
          fulfillmentStatus: 'halted',
          version: row.version + 1,
          updatedAt: now,
        };
        audit(d, 'work.request_changes_requested', 'work_request', row.id, {
          stepId: step.id,
        });
        break;
      }
      default:
        return invalidField(ctx, '/decision');
    }
    d.state.requests.set(row.id, updated);
    projectRequestDecision(d, updated);
    const result = hydrateRequest(d, updated);
    saveReceipt(d, 'POST', route, keyResult.key, input, 200, result);
    return jsonResponse(result, 200, ctx.requestId);
  });
}
