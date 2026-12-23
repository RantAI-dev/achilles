import { jsonResponse, readJsonObject, type FieldError } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import type { WorkItem } from '../state';
import {
  audit,
  checkIntField,
  checkStringField,
  conflict,
  denied,
  deliveryExtras,
  invalidBody,
  invalidField,
  isActiveMember,
  itemAccess,
  newId,
  notFound,
  nowIso,
  paginateRows,
  parseIdValue,
  parseListQuery,
  requireIdempotencyKey,
  saveReceipt,
  lookupReceipt,
  trimmedText,
  userCanReadProject,
  validateKeys,
  withDeliveryContext,
  type ApprovalLinkRecord,
  type ApprovalLinkStatus,
  type DeliveryContext,
  type RequestStepRow,
  type WorkItemApprovalLink,
  type WorkRequestRow,
} from './shared';
import { requestReadable } from './requestState';
import { getExtras, appendHistory } from '../items/extras';
import { recomputeEpicCategory } from '../items/graph';

interface CreateApprovalInput {
  expectedVersion: number;
  approverId: string;
  title: string | null;
  description: string | null;
  stepName: string | null;
}

function parseCreateApprovalInput(
  obj: Record<string, unknown>
): { ok: true; value: CreateApprovalInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(
    obj,
    new Set(['expectedVersion', 'approverId', 'title', 'description', 'stepName']),
    errors
  );
  checkIntField(obj, 'expectedVersion', errors, { required: true });
  checkStringField(obj, 'approverId', errors, { required: true });
  for (const key of ['title', 'description', 'stepName']) {
    checkStringField(obj, key, errors, { nullable: true });
  }
  if (errors.length > 0) return { ok: false, errors };
  const nullable = (key: string): string | null =>
    (obj[key] as string | null | undefined) ?? null;
  return {
    ok: true,
    value: {
      expectedVersion: obj.expectedVersion as number,
      approverId: obj.approverId as string,
      title: nullable('title'),
      description: nullable('description'),
      stepName: nullable('stepName'),
    },
  };
}

function approverCanReadItem(
  d: DeliveryContext,
  approverId: string,
  item: WorkItem
): boolean {
  if (!isActiveMember(d, approverId)) return false;
  const membership = d.ctx.store.findMembership(d.caller.orgId, approverId);
  if (!membership || membership.role === 'guest') return false;
  if (item.projectId) {
    return userCanReadProject(d, approverId, item.projectId);
  }
  if (membership.role === 'admin' || membership.role === 'owner') return true;
  if (item.assigneeId === approverId || item.reporterId === approverId) return true;
  if (item.teamId) {
    const team = d.ctx.store.teams.get(item.teamId);
    if (team && team.orgId === d.caller.orgId && team.leadId === approverId) return true;
  }
  if (item.category === 'triage') {
    return [...d.ctx.store.teams.values()].some(
      (team) => team.orgId === d.caller.orgId && team.leadId === approverId
    );
  }
  return false;
}

export function toApprovalLink(
  d: DeliveryContext,
  link: ApprovalLinkRecord
): WorkItemApprovalLink {
  const request = d.state.requests.get(link.requestId);
  const step = request?.steps?.find((candidate) => candidate.id === link.requestStepId);
  const item = d.state.items.get(link.itemId);
  return {
    id: link.id,
    itemId: link.itemId,
    requestId: link.requestId,
    requestNumber: request?.requestNumber ?? '',
    requestVersion: request?.version ?? 0,
    stepId: link.requestStepId,
    stepName: step?.name ?? 'Approval',
    approverId: step?.approverId ?? null,
    revision: link.revision,
    status: link.status,
    decidedBy: link.decidedBy,
    decidedAt: link.decidedAt,
    reason: link.reason,
    version: link.version,
    itemVersion: item?.version ?? 0,
    createdAt: link.createdAt,
    updatedAt: link.updatedAt,
  };
}

function updateProjectedItem(
  d: DeliveryContext,
  itemId: string,
  status: ApprovalLinkStatus,
  reason: string | null,
  now: string,
  event: string,
  action: string,
  metadata: Record<string, unknown>
): void {
  const item = d.state.items.get(itemId);
  if (!item) return;
  item.version += 1;
  item.updatedAt = now;
  if (item.typeKey === 'approval') {
    item.category =
      status === 'approved'
        ? 'done'
        : status === 'changes_requested'
          ? 'in_progress'
          : 'in_review';
    if (item.parentId) recomputeEpicCategory(d.state, item.parentId, now);
  }
  appendHistory(
    getExtras(d.state),
    item.id,
    {
      actorId: d.caller.userId,
      event,
      version: item.version,
      reason,
      commentId: null,
    },
    now,
    typeof metadata.requestId === 'string' ? metadata.requestId : undefined
  );
  audit(d, action, 'work_item', item.id, metadata);
}

function decisionStatus(decision: string): ApprovalLinkStatus {
  switch (decision) {
    case 'approved':
      return 'approved';
    case 'declined':
      return 'declined';
    case 'changes_requested':
      return 'changes_requested';
    case 'duplicate':
      return 'declined';
    default:
      return 'pending';
  }
}

export function projectRequestDecision(
  d: DeliveryContext,
  row: WorkRequestRow
): void {
  const extras = deliveryExtras(d.state);
  const target = decisionStatus(row.decisionStatus);
  const now = row.updatedAt;
  for (const link of extras.approvalLinks.values()) {
    if (link.requestId !== row.id) continue;
    // Never let a decision for another revision move the projection.
    if (link.revision !== row.revision) continue;
    const step = row.steps.find((candidate) => candidate.id === link.requestStepId);
    const decidedBy = target === 'pending' ? null : (step?.decidedBy ?? row.reviewerId);
    const decidedAt = target === 'pending' ? null : (step?.decidedAt ?? null);
    const reason =
      target === 'pending' ? null : (row.decisionReason ?? step?.reason ?? null);
    if (
      link.status === target &&
      link.decidedBy === decidedBy &&
      link.decidedAt === decidedAt &&
      link.reason === reason
    ) {
      continue;
    }
    link.status = target;
    link.decidedBy = decidedBy;
    link.decidedAt = decidedAt;
    link.reason = reason;
    link.version += 1;
    link.updatedAt = now;
    updateProjectedItem(
      d,
      link.itemId,
      target,
      reason,
      now,
      'approval_decided',
      'work.item_approval_decided',
      {
        linkId: link.id,
        requestId: row.id,
        revision: row.revision,
        status: target,
      }
    );
  }
}

export function projectRequestResubmission(
  d: DeliveryContext,
  oldRevision: number,
  updated: WorkRequestRow,
  stepMap: ReadonlyArray<{ oldId: string; newId: string }>,
  note: string
): void {
  const extras = deliveryExtras(d.state);
  const now = updated.updatedAt;
  for (const link of extras.approvalLinks.values()) {
    if (link.requestId !== updated.id || link.revision !== oldRevision) continue;
    const mapped = stepMap.find((entry) => entry.oldId === link.requestStepId);
    if (!mapped) continue;
    link.requestStepId = mapped.newId;
    link.revision = updated.revision;
    link.status = 'pending';
    link.decidedBy = null;
    link.decidedAt = null;
    link.reason = note;
    link.version += 1;
    link.updatedAt = now;
    updateProjectedItem(
      d,
      link.itemId,
      'pending',
      note,
      now,
      'approval_resubmitted',
      'work.item_approval_resubmitted',
      {
        linkId: link.id,
        requestId: updated.id,
        revision: updated.revision,
        status: 'pending',
      }
    );
  }
}

export function handleCreateWorkApprovalRequest(
  ctx: RequestContext
): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseCreateApprovalInput(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const itemParsed = parseIdValue(ctx, ctx.params.itemId ?? '', 'itemId');
    if (!itemParsed.ok) return itemParsed.response;
    const input = shape.value;
    if (input.expectedVersion <= 0) return invalidField(ctx, '/expectedVersion');
    const keyResult = requireIdempotencyKey(ctx);
    if (!keyResult.ok) return keyResult.response;

    const read = itemAccess(d, itemParsed.value, false);
    if (!read.ok) return read.response;
    const route = `/work-items/${itemParsed.value}/approval-requests`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, input);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      const saved = replay.receipt.response as WorkItemApprovalLink;
      if (!requestReadable(d, saved.requestId)) return notFound(ctx);
      return jsonResponse(saved, 201, ctx.requestId);
    }
    if (d.acl.guest) return denied(ctx);
    const edit = itemAccess(d, itemParsed.value, true);
    if (!edit.ok) return edit.response;
    const item = edit.item;
    if (
      item.isArchived ||
      item.version !== input.expectedVersion ||
      item.typeKey === 'epic'
    ) {
      return conflict(ctx);
    }

    const approverParsed = parseIdValue(ctx, input.approverId, '/approverId');
    if (!approverParsed.ok) return approverParsed.response;
    if (approverParsed.value === d.caller.userId) {
      return invalidField(ctx, '/approverId');
    }
    if (!approverCanReadItem(d, approverParsed.value, item)) {
      return invalidField(ctx, '/approverId');
    }

    let title = item.title;
    if (input.title !== null) {
      const checked = trimmedText(input.title, 1, 160);
      if (checked === null) return invalidField(ctx, '/title');
      title = checked;
    }
    let description = item.description.slice(0, 4000);
    if (input.description !== null) {
      if (input.description.length > 4000) return invalidField(ctx, '/description');
      description = input.description;
    }
    let stepName = 'Approval';
    if (input.stepName !== null) {
      const checked = trimmedText(input.stepName, 1, 120);
      if (checked === null) return invalidField(ctx, '/stepName');
      stepName = checked;
    }

    const now = nowIso();
    const requestId = newId();
    const stepId = newId();
    const linkId = newId();
    const requestNumber = d.state.nextKey('REQ');
    const step: RequestStepRow = {
      id: stepId,
      revision: 1,
      name: stepName,
      approverId: approverParsed.value,
      teamId: null,
      status: 'pending',
      decidedBy: null,
      decidedAt: null,
      reason: null,
    };
    const request: WorkRequestRow = {
      id: requestId,
      requestNumber,
      serviceId: 'work_approval',
      formVersion: 1,
      title,
      description,
      reporterId: d.caller.userId,
      projectId: item.projectId ?? null,
      destinationTeamId: item.teamId ?? null,
      priority: item.priority ?? 'medium',
      answers: { workItemId: item.id, workItemKey: item.key },
      sourceKind: 'work',
      sourceId: item.id,
      decisionStatus: 'pending',
      decisionReason: null,
      reviewerId: null,
      fulfillmentMode: 'none',
      fulfillmentStatus: 'not_started',
      fulfillmentStepId: null,
      resultItemId: null,
      resultItemKey: null,
      hasResultAccess: false,
      revision: 1,
      version: 1,
      steps: [step],
      createdAt: now,
      updatedAt: now,
    };
    d.state.requests.set(requestId, request);
    item.version += 1;
    item.updatedAt = now;
    const link: ApprovalLinkRecord = {
      id: linkId,
      itemId: item.id,
      requestId,
      requestStepId: stepId,
      revision: 1,
      status: 'pending',
      decidedBy: null,
      decidedAt: null,
      reason: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    deliveryExtras(d.state).approvalLinks.set(linkId, link);
    appendHistory(
      getExtras(d.state),
      item.id,
      {
        actorId: d.caller.userId,
        event: 'approval_requested',
        version: item.version,
        reason: null,
        commentId: null,
      },
      now,
      requestId
    );
    audit(d, 'work.item_approval_requested', 'work_item', item.id, {
      linkId,
      requestId,
      stepId,
      revision: 1,
      status: 'pending',
    });
    const result = toApprovalLink(d, link);
    saveReceipt(d, 'POST', route, keyResult.key, input, 201, result);
    return jsonResponse(result, 201, ctx.requestId);
  });
}

export function handleListWorkApprovalRequests(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, (d) => {
    const itemParsed = parseIdValue(ctx, ctx.params.itemId ?? '', 'itemId');
    if (!itemParsed.ok) return itemParsed.response;
    const read = itemAccess(d, itemParsed.value, false);
    if (!read.ok) return read.response;
    const parsed = parseListQuery(ctx, []);
    if (!parsed.ok) return parsed.response;
    const rows = [...deliveryExtras(d.state).approvalLinks.values()]
      .filter((link) => link.itemId === itemParsed.value)
      .filter((link) => requestReadable(d, link.requestId))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((link) => toApprovalLink(d, link));
    const page = paginateRows(rows, parsed.page, (row) => row.id);
    return jsonResponse(page, 200, ctx.requestId);
  });
}
