import { replayItem } from './replay';
import { jsonResponse, parseUuid, type FieldError, fieldError } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import { randomUuid } from '../../../lib/randomUuid';
import { notifyWorkAssigned, notifyWorkBulkAssigned } from '../../workNotifications';
import type { Schema, WorkItem } from '../state';
import {
  conflict,
  denied,
  invalidField,
  invalidFields,
  missing,
  openWork,
  parsePathId,
  requireFeatureRead,
  requireItemEdit,
  requireProductRead,
  requireProjectRead,
  requireTeamExists,
  validateAssignee,
  type WorkScope,
} from './access';
import {
  parseBulkEdit,
  parseNewWorkItem,
  parsePatchWorkItem,
  readJsonBody,
  type NewWorkItemInput,
} from './bodies';
import { applyNext, computeNext, type NextItemState, validateChangesDomain } from './changes';
import {
  appendHistory,
  lookupReceipt,
  readIdempotencyKey,
  replayResponse,
  storeReceipt,
} from './extras';
import { itemDepth, recomputeEpicCategory } from './graph';
import { checkCreateImagesQuota, probeCreateImages, registerImagesInCreate } from './images';
import { toDetail, toSummary } from './projection';
import {
  charCount,
  normalizeTypeKey,
  validateChecklistTexts,
  validateDateRange,
  validateDateValue,
  validateLabelsValue,
  validatePriorityValue,
  validateTitleValue,
} from './validation';

function bodyId(ctx: RequestContext, raw: string, field: string): string | Response {
  const id = parseUuid(raw);
  return id ?? invalidField(ctx.requestId, field);
}

function semanticNewItem(
  work: WorkScope,
  input: NewWorkItemInput,
): { ok: true; value: NewWorkItemInput } | { ok: false; response: Response } {
  const { ctx } = work;
  const title = validateTitleValue(input.title, '/title');
  if (!title.ok) return { ok: false, response: invalidField(ctx.requestId, title.error.field) };
  const typeKey = normalizeTypeKey(input.typeKey, '/typeKey');
  if (!typeKey.ok) return { ok: false, response: invalidField(ctx.requestId, typeKey.error.field) };
  const priority = validatePriorityValue(input.priority, '/priority');
  if (!priority.ok) return { ok: false, response: invalidField(ctx.requestId, priority.error.field) };
  if (charCount(input.description) > 20_000) {
    return { ok: false, response: invalidField(ctx.requestId, '/description') };
  }
  if (charCount(input.acceptance) > 10_000) {
    return { ok: false, response: invalidField(ctx.requestId, '/acceptance') };
  }
  if (input.startOn !== null) {
    const checked = validateDateValue(input.startOn, '/startOn');
    if (!checked.ok) return { ok: false, response: invalidField(ctx.requestId, '/startOn') };
  }
  if (input.dueOn !== null) {
    const checked = validateDateValue(input.dueOn, '/dueOn');
    if (!checked.ok) return { ok: false, response: invalidField(ctx.requestId, '/dueOn') };
  }
  if (input.publishOn !== null) {
    const checked = validateDateValue(input.publishOn, '/publishOn');
    if (!checked.ok) return { ok: false, response: invalidField(ctx.requestId, '/publishOn') };
  }
  const rangeError = validateDateRange(input.startOn, input.dueOn, '/dueOn');
  if (rangeError) return { ok: false, response: invalidField(ctx.requestId, rangeError.field) };
  const labels = validateLabelsValue(input.labels, '/labels');
  if (!labels.ok) return { ok: false, response: invalidField(ctx.requestId, '/labels') };
  const checklist = validateChecklistTexts(input.checklist, '/checklist');
  if (!checklist.ok) return { ok: false, response: invalidField(ctx.requestId, '/checklist') };

  const projectId = input.projectId === null ? null : bodyId(ctx, input.projectId, '/projectId');
  if (projectId instanceof Response) return { ok: false, response: projectId };
  const teamId = input.teamId === null ? null : bodyId(ctx, input.teamId, '/teamId');
  if (teamId instanceof Response) return { ok: false, response: teamId };
  const parentId = input.parentId === null ? null : bodyId(ctx, input.parentId, '/parentId');
  if (parentId instanceof Response) return { ok: false, response: parentId };
  const assigneeId = input.assigneeId === null ? null : bodyId(ctx, input.assigneeId, '/assigneeId');
  if (assigneeId instanceof Response) return { ok: false, response: assigneeId };
  const productIds: string[] = [];
  for (const raw of input.productIds) {
    const id = bodyId(ctx, raw, '/productIds');
    if (id instanceof Response) return { ok: false, response: id };
    if (!productIds.includes(id)) productIds.push(id);
  }
  const featureIds: string[] = [];
  for (const raw of input.featureIds) {
    const id = bodyId(ctx, raw, '/featureIds');
    if (id instanceof Response) return { ok: false, response: id };
    if (!featureIds.includes(id)) featureIds.push(id);
  }
  return {
    ok: true,
    value: {
      ...input,
      title: title.value,
      typeKey: typeKey.value,
      priority: priority.value,
      labels: labels.value,
      checklist: checklist.value,
      projectId,
      teamId,
      parentId,
      assigneeId,
      productIds,
      featureIds,
    },
  };
}

export async function handleCreateWorkItem(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parseNewWorkItem(body.body);
  if (!parsed.ok) return invalidFields(ctx.requestId, parsed.errors);
  const key = readIdempotencyKey(ctx, true);
  if (!key.ok) return key.response;
  const receiptKey = key.key!;
  const route = '/work-items';

  const existing = lookupReceipt(work.extras, work.caller.userId, 'POST', route, receiptKey, parsed.value);
  if (existing.kind === 'conflict') return conflict(ctx.requestId);
  if (existing.kind === 'replay') return replayItem(work, existing.record);

  if (work.caller.role === 'guest') return denied(ctx.requestId);
  const probedImages = probeCreateImages(work, parsed.value.imageBlobIds);
  if (!probedImages.ok) return probedImages.response;
  const semantic = semanticNewItem(work, parsed.value);
  if (!semantic.ok) return semantic.response;
  const input = semantic.value;

  if (input.projectId !== null) {
    const projectError = requireProjectRead(work, input.projectId, true);
    if (projectError) return projectError;
  }
  if (input.teamId !== null) {
    const teamError = requireTeamExists(work, input.teamId);
    if (teamError) return teamError;
  }
  if (input.assigneeId !== null) {
    const assigneeError = validateAssignee(work, input.assigneeId, input.projectId, '/assigneeId');
    if (assigneeError) return assigneeError;
  }

  if (input.parentId !== null) {
    if (input.typeKey === 'epic') return conflict(ctx.requestId);
    const parentRes = requireItemEdit(work, input.parentId);
    if (!parentRes.ok) return parentRes.response;
    const parent = parentRes.item;
    if (
      parent.isArchived ||
      parent.typeKey === 'approval' ||
      parent.projectId !== input.projectId ||
      ((parent.category === 'done' || parent.category === 'declined') && parent.typeKey !== 'epic') ||
      itemDepth(work.state, parent.id) > 1
    ) {
      return conflict(ctx.requestId);
    }
  }
  for (const productId of input.productIds) {
    const productError = requireProductRead(work, productId, false);
    if (productError) return productError;
  }
  for (const featureId of input.featureIds) {
    const featureError = requireFeatureRead(work, featureId, false);
    if (featureError) return featureError;
  }
  const quotaError = checkCreateImagesQuota(work, probedImages.images);
  if (quotaError) return quotaError;

  const now = ctx.store.nowIso();
  const row = work.state.createItem(
    input.title,
    input.assigneeId,
    work.caller.userId,
    input.projectId,
    input.teamId,
    {
      typeKey: input.typeKey,
      category: 'todo',
      priority: input.priority,
      description: input.description,
      acceptance: input.acceptance,
      startOn: input.startOn,
      dueOn: input.dueOn,
      publishOn: input.publishOn,
      publishedAt: null,
      labels: input.labels,
      fieldValues: input.fieldValues,
      productIds: input.productIds,
      featureIds: input.featureIds,
      parentId: input.parentId,
      isArchived: false,
      duplicateOfId: null,
      watcherIds: [],
      blockedByIds: [],
      blockingIds: [],
      relatedIds: [],
      checklist: [],
    },
  );
  const entries: Schema['ChecklistEntry'][] = input.checklist.map((text, position) => ({
    id: randomUuid(),
    itemId: row.id,
    position,
    text,
    isDone: false,
    promotedItemId: null,
    createdAt: now,
    updatedAt: now,
  }));
  row.checklist = entries;
  if (input.parentId !== null) recomputeEpicCategory(work.state, input.parentId, now);
  registerImagesInCreate(work, row.id, probedImages.images);
  if (row.assigneeId !== null) {
    notifyWorkAssigned(ctx.store, work.caller.orgId, work.caller.userId, row);
  }
  appendHistory(
    work.extras,
    row.id,
    { actorId: work.caller.userId, event: 'created', version: 1, reason: null, commentId: null },
    now,
  );
  ctx.store.audit(work.caller.orgId, 'work.item_created', 'work_item', row.id, { key: row.key });

  const detail = toDetail(work, row);
  storeReceipt(work.extras, work.caller.userId, 'POST', route, receiptKey, parsed.value, 201, detail);
  return jsonResponse(detail, 201, ctx.requestId);
}

export async function handlePatchWorkItem(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parsePatchWorkItem(body.body);
  if (!parsed.ok) return invalidFields(ctx.requestId, parsed.errors);
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  if (parsed.value.expectedVersion <= 0) return invalidField(ctx.requestId, '/expectedVersion');

  const itemRes = requireItemEdit(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const changes = validateChangesDomain(work, parsed.value.changes, '/changes');
  if (!changes.ok) return changes.response;
  const nextRes = computeNext(work, itemRes.item, changes.value, parsed.value.expectedVersion, '/changes');
  if (!nextRes.ok) return nextRes.response;
  const prevAssigneeId = itemRes.item.assigneeId ?? null;
  const now = ctx.store.nowIso();
  applyNext(work, itemRes.item, nextRes.next, now);
  if (!nextRes.next.isArchived && nextRes.next.assigneeId !== null && nextRes.next.assigneeId !== prevAssigneeId) {
    notifyWorkAssigned(ctx.store, work.caller.orgId, work.caller.userId, itemRes.item);
  }
  ctx.store.audit(work.caller.orgId, 'work.item_updated', 'work_item', itemRes.item.id);
  return jsonResponse(toDetail(work, itemRes.item), 200, ctx.requestId);
}

export async function handleBulkEditWorkItems(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parseBulkEdit(body.body);
  if (!parsed.ok) return invalidFields(ctx.requestId, parsed.errors);
  const key = readIdempotencyKey(ctx, false);
  if (!key.ok) return key.response;

  const input = parsed.value;
  if (input.targets.length === 0 || input.targets.length > 100) {
    return invalidField(ctx.requestId, '/targets');
  }
  const route = '/work-items/bulk-edit';
  if (key.key !== null) {
    const existing = lookupReceipt(work.extras, work.caller.userId, 'POST', route, key.key, input);
    if (existing.kind === 'conflict') return conflict(ctx.requestId);
    if (existing.kind === 'replay') {
      const saved = JSON.parse(existing.record.bodyJson) as { items: ReturnType<typeof toSummary>[] };
      for (const item of saved.items) {
        const row = work.state.items.get(item.id);
        if (!row || !work.acl.item(item.id) || row.projectId !== item.projectId || row.parentId !== item.parentId) {
          return missing(ctx.requestId);
        }
      }
      return replayResponse(existing.record, ctx.requestId);
    }
  }
  if (work.caller.role === 'guest') return denied(ctx.requestId);

  const targetErrors: FieldError[] = [];
  const pairs: Array<{ id: string; expectedVersion: number }> = [];
  const seen = new Set<string>();
  input.targets.forEach((target, index) => {
    const id = parseUuid(target.id);
    if (!id) {
      targetErrors.push(fieldError(`/targets/${index}/id`, 'invalid_value', 'Check the value of this field.'));
      return;
    }
    if (target.expectedVersion <= 0) {
      targetErrors.push(fieldError(`/targets/${index}/expectedVersion`, 'invalid_value', 'Check the value of this field.'));
      return;
    }
    if (seen.has(id)) {
      targetErrors.push(fieldError('/targets', 'invalid_value', 'Check the value of this field.'));
      return;
    }
    seen.add(id);
    pairs.push({ id, expectedVersion: target.expectedVersion });
  });
  if (targetErrors.length > 0) return invalidFields(ctx.requestId, targetErrors);
  pairs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const changes = validateChangesDomain(work, input.changes, '/changes');
  if (!changes.ok) return changes.response;

  const plans: Array<{ row: WorkItem; prevAssigneeId: string | null; next: NextItemState }> = [];
  const planById = new Map<string, { row: WorkItem; prevAssigneeId: string | null; next: NextItemState }>();
  for (const pair of pairs) {
    const itemRes = requireItemEdit(work, pair.id);
    if (!itemRes.ok) return itemRes.response;
    const nextRes = computeNext(work, itemRes.item, changes.value, pair.expectedVersion, '/changes');
    if (!nextRes.ok) return nextRes.response;
    const plan = { row: itemRes.item, prevAssigneeId: itemRes.item.assigneeId ?? null, next: nextRes.next };
    plans.push(plan);
    planById.set(pair.id, plan);
  }

  const now = ctx.store.nowIso();
  const ids: string[] = [];
  for (const plan of plans) {
    applyNext(work, plan.row, plan.next, now);
    ids.push(plan.row.id);
  }
  const newlyAssigned: WorkItem[] = [];
  for (const target of input.targets) {
    const targetId = parseUuid(target.id);
    const plan = targetId ? planById.get(targetId) : undefined;
    if (plan && !plan.next.isArchived && plan.next.assigneeId !== null && plan.next.assigneeId !== plan.prevAssigneeId) {
      newlyAssigned.push(plan.row);
    }
  }
  if (newlyAssigned.length > 0) {
    notifyWorkBulkAssigned(ctx.store, work.caller.orgId, work.caller.userId, newlyAssigned);
  }
  ctx.store.audit(
    work.caller.orgId,
    'work.items_bulk_edited',
    'work_item',
    ids[0] ?? randomUuid(),
    { count: ids.length },
  );
  const result = {
    items: [...ids]
      .sort()
      .map((id) => work.state.items.get(id))
      .filter((row): row is WorkItem => row !== undefined)
      .map((row) => toSummary(work, row)),
  };
  if (key.key !== null) {
    storeReceipt(work.extras, work.caller.userId, 'POST', route, key.key, input, 200, result);
  }
  return jsonResponse(result, 200, ctx.requestId);
}
