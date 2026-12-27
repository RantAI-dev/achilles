import { jsonResponse, readJsonObject } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import type { WorkItem } from '../state';
import {
  audit,
  conflict,
  cloneJson,
  deliveryExtras,
  denied,
  invalidBody,
  invalidField,
  isPlainObject,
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
  type DeliveryContext,
  type WorkRequestRow,
} from './shared';
import {
  findRequest,
  hydrateRequest,
  replayRequest,
  requireFulfillRequest,
  requireReadRequest,
  validateAssigneeForTarget,
} from './requestState';
import { projectRequestResubmission } from './approvals';
import {
  parseFulfillInput,
  parseResolveInput,
  parseResubmitInput,
} from './decisionInputs';

export function createFulfillmentItem(
  d: DeliveryContext,
  row: WorkRequestRow,
  assigneeId: string,
  projectId: string | null,
  teamId: string | null,
  priority: string
): WorkItem {
  return d.state.createItem(
    row.title,
    assigneeId,
    row.reporterId,
    projectId,
    teamId,
    {
      priority,
      description: row.description,
      typeKey: 'request',
    }
  );
}

export function handleResubmitRequest(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseResubmitInput(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const idParsed = parseIdValue(ctx, ctx.params.requestId ?? '', 'requestId');
    if (!idParsed.ok) return idParsed.response;
    const keyResult = requireIdempotencyKey(ctx);
    if (!keyResult.ok) return keyResult.response;
    const input = shape.value;
    const found = findRequest(d, idParsed.value);
    if (!found.ok) return found.response;
    const readError = requireReadRequest(d, found.raw, found.steps);
    if (readError) return readError;
    if (found.raw.reporterId !== d.caller.userId) return denied(ctx);
    const route = `/requests/${idParsed.value}/resubmit`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, input);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      return jsonResponse(replayRequest(d, replay.receipt.response as WorkRequestRow, found.raw), 200, ctx.requestId);
    }
    const row = found.raw;
    if (
      row.decisionStatus !== 'changes_requested' ||
      row.version !== input.expectedVersion
    ) {
      return conflict(ctx);
    }
    const note = trimmedText(input.revisionNote, 1, 500);
    if (note === null) return invalidField(ctx, '/revisionNote');
    let answers: unknown;
    if (input.answers !== null) {
      if (!isPlainObject(input.answers)) return invalidField(ctx, '/answers');
      answers = cloneJson(input.answers);
    } else {
      answers = cloneJson(row.answers);
    }
    const nextRevision = row.revision + 1;
    const stepMap: Array<{ oldId: string; newId: string }> = [];
    const copied = found.steps
      .filter((candidate) => candidate.revision === row.revision)
      .map((candidate) => {
        const id = newId();
        stepMap.push({ oldId: candidate.id, newId: id });
        return {
          id,
          revision: nextRevision,
          name: candidate.name,
          approverId: candidate.approverId,
          teamId: candidate.teamId,
          status: 'pending',
          decidedBy: null,
          decidedAt: null,
          reason: null,
        };
      });
    const updated: WorkRequestRow = {
      ...row,
      answers,
      decisionStatus: 'pending',
      decisionReason: note,
      fulfillmentStatus: 'not_started',
      revision: nextRevision,
      version: row.version + 1,
      steps: [...found.steps, ...copied],
      updatedAt: nowIso(),
    };
    d.state.requests.set(row.id, updated);
    projectRequestResubmission(d, row.revision, updated, stepMap, note);
    audit(d, 'work.request_resubmitted', 'work_request', row.id, {
      revision: nextRevision,
    });
    const result = hydrateRequest(d, updated);
    saveReceipt(d, 'POST', route, keyResult.key, input, 200, result);
    return jsonResponse(result, 200, ctx.requestId);
  });
}

export function handleFulfillRequest(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseFulfillInput(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const idParsed = parseIdValue(ctx, ctx.params.requestId ?? '', 'requestId');
    if (!idParsed.ok) return idParsed.response;
    const keyResult = requireIdempotencyKey(ctx);
    if (!keyResult.ok) return keyResult.response;
    const input = shape.value;
    const found = findRequest(d, idParsed.value);
    if (!found.ok) return found.response;
    const authError = requireFulfillRequest(d, found.raw, found.steps);
    if (authError) return authError;
    const route = `/requests/${idParsed.value}/fulfill`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, input);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      return jsonResponse(replayRequest(d, replay.receipt.response as WorkRequestRow, found.raw), 200, ctx.requestId);
    }
    const row = found.raw;
    if (row.decisionStatus !== 'approved' || row.fulfillmentMode !== 'work_item') {
      return conflict(ctx);
    }
    const stepParsed = parseIdValue(
      ctx,
      input.fulfillmentStepId,
      '/fulfillmentStepId'
    );
    if (!stepParsed.ok) return stepParsed.response;
    const extras = deliveryExtras(d.state);
    const record = extras.fulfillments.get(row.id);
    if (!record || record.fulfillmentStepId !== stepParsed.value) {
      return conflict(ctx);
    }
    if (record.resultItemId !== null) {
      const result = hydrateRequest(d, row);
      saveReceipt(d, 'POST', route, keyResult.key, input, 200, result);
      return jsonResponse(result, 200, ctx.requestId);
    }
    const assignee = parseIdValue(ctx, input.assigneeId, '/assigneeId');
    if (!assignee.ok) return assignee.response;
    const inputProject = parseOptionalInputId(ctx, input.projectId, '/projectId');
    if (!inputProject.ok) return inputProject.response;
    const targetProject = inputProject.value ?? row.projectId;
    const inputTeam = parseOptionalInputId(ctx, input.teamId, '/teamId');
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
    const now = nowIso();
    const item = createFulfillmentItem(
      d,
      row,
      assignee.value,
      targetProject,
      targetTeam,
      targetPriority
    );
    record.status = 'in_progress';
    record.resultItemId = item.id;
    record.fulfilledBy = d.caller.userId;
    record.fulfilledAt = now;
    const updated: WorkRequestRow = {
      ...row,
      projectId: targetProject,
      destinationTeamId: targetTeam,
      priority: targetPriority,
      fulfillmentStatus: 'in_progress',
      resultItemId: item.id,
      version: row.version + 1,
      updatedAt: now,
    };
    d.state.requests.set(row.id, updated);
    if (updated.destinationTeamId !== null) d.state.teamDetachedRequests.delete(row.id);
    audit(d, 'work.request_fulfilled', 'work_request', row.id, {
      fulfillmentStepId: stepParsed.value,
      resultItemId: item.id,
    });
    const result = hydrateRequest(d, updated);
    saveReceipt(d, 'POST', route, keyResult.key, input, 200, result);
    return jsonResponse(result, 200, ctx.requestId);
  });
}

export function handleResolveRequest(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseResolveInput(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const idParsed = parseIdValue(ctx, ctx.params.requestId ?? '', 'requestId');
    if (!idParsed.ok) return idParsed.response;
    const keyResult = requireIdempotencyKey(ctx);
    if (!keyResult.ok) return keyResult.response;
    const input = shape.value;
    const found = findRequest(d, idParsed.value);
    if (!found.ok) return found.response;
    const authError = requireFulfillRequest(d, found.raw, found.steps);
    if (authError) return authError;
    const route = `/requests/${idParsed.value}/resolve`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, input);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      return jsonResponse(replayRequest(d, replay.receipt.response as WorkRequestRow, found.raw), 200, ctx.requestId);
    }
    const row = found.raw;
    if (
      row.decisionStatus !== 'approved' ||
      row.fulfillmentStatus !== 'in_progress' ||
      row.version !== input.expectedVersion
    ) {
      return conflict(ctx);
    }
    let note = '';
    if (input.note !== null) {
      const trimmed = trimmedText(input.note, 1, 500);
      if (trimmed === null) return invalidField(ctx, '/note');
      note = trimmed;
    }
    const now = nowIso();
    const record = deliveryExtras(d.state).fulfillments.get(row.id);
    if (record) {
      record.status = 'resolved';
      record.resolvedBy = d.caller.userId;
      record.resolvedAt = now;
      record.note = note;
    }
    const updated: WorkRequestRow = {
      ...row,
      fulfillmentStatus: 'resolved',
      version: row.version + 1,
      updatedAt: now,
    };
    d.state.requests.set(row.id, updated);
    audit(d, 'work.request_resolved', 'work_request', row.id);
    const result = hydrateRequest(d, updated);
    saveReceipt(d, 'POST', route, keyResult.key, input, 200, result);
    return jsonResponse(result, 200, ctx.requestId);
  });
}
