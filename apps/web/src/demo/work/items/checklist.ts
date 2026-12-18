import {
  jsonResponse,
  noContentResponse,
  trimWhitespace,
} from '../../http';
import type { RequestContext } from '../../handlers/auth';
import { randomUuid } from '../../../lib/randomUuid';
import { hasDuplicateTopLevelKey } from '../../jsonKeys';
import type { Schema, WorkItem } from '../state';
import {
  conflict,
  denied,
  invalidField,
  invalidFields,
  missing,
  openWork,
  parsePathId,
  requireItemEdit,
  requireItemRead,
  requireProjectRead,
} from './access';
import {
  parseNewChecklistEntry,
  parsePatchChecklistEntry,
  parsePromoteObject,
  readJsonBody,
  type PromoteChecklistInput,
} from './bodies';
import {
  appendHistory,
  lookupReceipt,
  parseExpectedVersionQuery,
  readIdempotencyKey,
  replayResponse,
  storeReceipt,
} from './extras';
import { itemDepth, recomputeEpicCategory } from './graph';
import { toDetail } from './projection';
import { charCount } from './validation';

function findEntry(row: WorkItem, entryId: string): { index: number; entry: Schema['ChecklistEntry'] } | null {
  const index = row.checklist.findIndex((entry) => entry.id === entryId);
  if (index === -1) return null;
  return { index, entry: row.checklist[index]! };
}

export async function handleAddChecklistEntry(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parseNewChecklistEntry(body.body);
  if (!parsed.ok) return invalidFields(ctx.requestId, parsed.errors);
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const key = readIdempotencyKey(ctx, false);
  if (!key.ok) return key.response;
  if (parsed.value.expectedVersion <= 0) return invalidField(ctx.requestId, '/expectedVersion');
  const text = trimWhitespace(parsed.value.text);
  const textLength = charCount(text);
  if (textLength < 1 || textLength > 160) return invalidField(ctx.requestId, '/text');

  const route = `/work-items/${itemId.id}/checklist`;
  if (key.key !== null) {
    const existing = lookupReceipt(work.extras, work.caller.userId, 'POST', route, key.key, parsed.value);
    if (existing.kind === 'conflict') return conflict(ctx.requestId);
    if (existing.kind === 'replay') {
      const saved = JSON.parse(existing.record.bodyJson) as Schema['ChecklistEntry'];
      if (!work.acl.item(saved.itemId)) return missing(ctx.requestId);
      return replayResponse(existing.record, ctx.requestId);
    }
  }

  const itemRes = requireItemEdit(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const row = itemRes.item;
  if (row.isArchived || row.version !== parsed.value.expectedVersion) return conflict(ctx.requestId);
  if (row.checklist.length >= 100) return conflict(ctx.requestId);

  const now = ctx.store.nowIso();
  row.version = parsed.value.expectedVersion + 1;
  row.updatedAt = now;
  const maxPosition = row.checklist.reduce((max, entry) => Math.max(max, entry.position), -1);
  const entry: Schema['ChecklistEntry'] = {
    id: randomUuid(),
    itemId: row.id,
    position: maxPosition + 1,
    text,
    isDone: false,
    promotedItemId: null,
    createdAt: now,
    updatedAt: now,
  };
  row.checklist = [...row.checklist, entry];
  ctx.store.audit(work.caller.orgId, 'work.checklist_added', 'work_item', row.id, { entryId: entry.id });
  if (key.key !== null) {
    storeReceipt(work.extras, work.caller.userId, 'POST', route, key.key, parsed.value, 201, entry);
  }
  return jsonResponse(entry, 201, ctx.requestId);
}

export async function handlePatchChecklistEntry(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parsePatchChecklistEntry(body.body);
  if (!parsed.ok) return invalidFields(ctx.requestId, parsed.errors);
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const entryId = parsePathId(ctx, 'entryId');
  if (!entryId.ok) return entryId.response;
  if (parsed.value.expectedVersion <= 0) return invalidField(ctx.requestId, '/expectedVersion');
  if (parsed.value.text === undefined && parsed.value.isDone === undefined) {
    return invalidField(ctx.requestId, '/');
  }
  let nextText: string | undefined;
  if (parsed.value.text !== undefined) {
    const trimmed = trimWhitespace(parsed.value.text);
    const len = charCount(trimmed);
    if (len < 1 || len > 160) return invalidField(ctx.requestId, '/text');
    nextText = trimmed;
  }

  const itemRes = requireItemEdit(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const row = itemRes.item;
  if (row.isArchived || row.version !== parsed.value.expectedVersion) return conflict(ctx.requestId);
  const found = findEntry(row, entryId.id);
  if (!found) return missing(ctx.requestId);
  const promoted = found.entry.promotedItemId ?? null;
  if (promoted !== null) return conflict(ctx.requestId);

  const now = ctx.store.nowIso();
  row.version = parsed.value.expectedVersion + 1;
  row.updatedAt = now;
  const updated: Schema['ChecklistEntry'] = {
    ...found.entry,
    text: nextText ?? found.entry.text,
    isDone: parsed.value.isDone ?? found.entry.isDone,
    updatedAt: now,
  };
  row.checklist = row.checklist.map((entry, index) => (index === found.index ? updated : entry));
  ctx.store.audit(work.caller.orgId, 'work.checklist_updated', 'work_item', row.id, { entryId: entryId.id });
  return jsonResponse(updated, 200, ctx.requestId);
}

export async function handleDeleteChecklistEntry(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const entryId = parsePathId(ctx, 'entryId');
  if (!entryId.ok) return entryId.response;
  const query = parseExpectedVersionQuery(ctx, true);
  if (!query.ok) return query.response;
  const expectedVersion = query.value!;

  const itemRes = requireItemEdit(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const row = itemRes.item;
  if (row.isArchived || row.version !== expectedVersion) return conflict(ctx.requestId);
  const found = findEntry(row, entryId.id);
  if (!found) return missing(ctx.requestId);
  const promoted = found.entry.promotedItemId ?? null;
  if (promoted !== null) return conflict(ctx.requestId);

  row.checklist = row.checklist.filter((entry) => entry.id !== entryId.id);
  row.version = expectedVersion + 1;
  row.updatedAt = ctx.store.nowIso();
  ctx.store.audit(work.caller.orgId, 'work.checklist_deleted', 'work_item', row.id, { entryId: entryId.id });
  return noContentResponse(ctx.requestId);
}

async function readPromoteBody(
  ctx: RequestContext,
): Promise<{ ok: true; value: PromoteChecklistInput } | { ok: false; response: Response }> {
  const rawBody = ctx.init.body;
  let text = '';
  if (rawBody !== undefined && rawBody !== null) {
    text = typeof rawBody === 'string' ? rawBody : await new Response(rawBody).text();
  }
  if (text.length === 0) return { ok: true, value: { expectedVersion: null } };
  let parsedJson: unknown;
  try {
    if (hasDuplicateTopLevelKey(text)) return { ok: false, response: invalidField(ctx.requestId, '/') };
    parsedJson = JSON.parse(text);
  } catch {
    return { ok: false, response: invalidField(ctx.requestId, '/') };
  }
  if (parsedJson === null || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
    return { ok: false, response: invalidField(ctx.requestId, '/') };
  }
  const parsed = parsePromoteObject(parsedJson as Record<string, unknown>);
  if (!parsed.ok) return { ok: false, response: invalidFields(ctx.requestId, parsed.errors) };
  return { ok: true, value: parsed.value };
}

export async function handlePromoteChecklistEntry(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readPromoteBody(ctx);
  if (!body.ok) return body.response;
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const entryId = parsePathId(ctx, 'entryId');
  if (!entryId.ok) return entryId.response;
  const key = readIdempotencyKey(ctx, false);
  if (!key.ok) return key.response;
  const input = body.value;
  if (input.expectedVersion !== null && input.expectedVersion <= 0) {
    return invalidField(ctx.requestId, '/expectedVersion');
  }

  const route = `/work-items/${itemId.id}/checklist/${entryId.id}/promote`;
  if (key.key !== null) {
    const existing = lookupReceipt(work.extras, work.caller.userId, 'POST', route, key.key, input);
    if (existing.kind === 'conflict') return conflict(ctx.requestId);
    if (existing.kind === 'replay') {
      const saved = JSON.parse(existing.record.bodyJson) as { id: string };
      if (!work.acl.item(saved.id)) return missing(ctx.requestId);
      return replayResponse(existing.record, ctx.requestId, 200);
    }
  }
  if (work.caller.role === 'guest') return denied(ctx.requestId);
  const itemRes = requireItemEdit(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const row = itemRes.item;
  const found = findEntry(row, entryId.id);
  if (!found) return missing(ctx.requestId);

  const existingChildId = found.entry.promotedItemId ?? null;
  if (existingChildId !== null) {
    const childRes = requireItemRead(work, existingChildId);
    if (!childRes.ok) return childRes.response;
    const detail = toDetail(work, childRes.item);
    if (key.key !== null) {
      storeReceipt(work.extras, work.caller.userId, 'POST', route, key.key, input, 200, detail);
    }
    return jsonResponse(detail, 200, ctx.requestId);
  }
  if (found.entry.isDone) return conflict(ctx.requestId);
  if (row.isArchived || row.typeKey === 'approval') return conflict(ctx.requestId);
  if (input.expectedVersion !== null && input.expectedVersion !== row.version) {
    return conflict(ctx.requestId);
  }
  if ((row.category === 'done' || row.category === 'declined') && row.typeKey !== 'epic') {
    return conflict(ctx.requestId);
  }
  if (itemDepth(work.state, row.id) > 1) return conflict(ctx.requestId);
  const promoteProject = row.projectId ?? null;
  if (promoteProject !== null) {
    const projectError = requireProjectRead(work, promoteProject, true);
    if (projectError) return projectError;
  }

  const now = ctx.store.nowIso();
  const activeProducts = row.productIds.filter((productId) => {
    const product = work.state.products.get(productId);
    return product !== undefined && !product.isArchived;
  });
  const child = work.state.createItem(
    found.entry.text,
    row.assigneeId,
    work.caller.userId,
    row.projectId ?? null,
    row.teamId ?? null,
    {
      typeKey: 'task',
      category: 'todo',
      priority: row.priority,
      parentId: row.id,
      dueOn: row.dueOn ?? null,
      productIds: activeProducts,
      isArchived: false,
      duplicateOfId: null,
    },
  );
  const updatedEntry: Schema['ChecklistEntry'] = {
    ...found.entry,
    promotedItemId: child.id,
    updatedAt: now,
  };
  row.checklist = row.checklist.map((entry, index) => (index === found.index ? updatedEntry : entry));
  row.version += 1;
  row.updatedAt = now;
  recomputeEpicCategory(work.state, row.id, now);
  appendHistory(
    work.extras,
    child.id,
    { actorId: work.caller.userId, event: 'created', version: 1, reason: null, commentId: null },
    now,
  );
  appendHistory(
    work.extras,
    row.id,
    {
      actorId: work.caller.userId,
      event: 'checklist_promoted',
      version: row.version,
      reason: null,
      commentId: null,
    },
    now,
  );
  ctx.store.audit(work.caller.orgId, 'work.checklist_promoted', 'work_item', row.id, {
    entryId: entryId.id,
    promotedItemId: child.id,
  });
  const detail = toDetail(work, child);
  if (key.key !== null) {
    storeReceipt(work.extras, work.caller.userId, 'POST', route, key.key, input, 201, detail);
  }
  return jsonResponse(detail, 201, ctx.requestId);
}
