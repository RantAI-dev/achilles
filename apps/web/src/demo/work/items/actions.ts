import { replayItem } from './replay';
import { jsonResponse, parseUuid, trimWhitespace } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import { notifyWorkTransitioned } from '../../workNotifications';
import {
  conflict,
  denied,
  invalidField,
  invalidFields,
  openWork,
  parsePathId,
  requireItemEdit,
  requireProjectRead,
  requireTeamExists,
  validateAssignee,
} from './access';
import {
  parseMoveWorkItem,
  parseReparentWorkItem,
  parseTransitionWorkItem,
  readJsonBody,
} from './bodies';
import {
  appendHistory,
  lookupReceipt,
  readIdempotencyKey,
  storeReceipt,
} from './extras';
import { activeBlockers, itemDepth, recomputeEpicCategory, subtreeHeight, waitGraphReaches } from './graph';
import { toDetail } from './projection';
import { validateCategoryValue, charCount } from './validation';


export async function handleMoveWorkItem(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parseMoveWorkItem(body.body);
  if (!parsed.ok) return invalidFields(ctx.requestId, parsed.errors);
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const key = readIdempotencyKey(ctx, false);
  if (!key.ok) return key.response;
  if (parsed.value.expectedVersion <= 0) return invalidField(ctx.requestId, '/expectedVersion');

  const route = `/work-items/${itemId.id}/move`;
  if (key.key !== null) {
    const existing = lookupReceipt(work.extras, work.caller.userId, 'POST', route, key.key, parsed.value);
    if (existing.kind === 'conflict') return conflict(ctx.requestId);
    if (existing.kind === 'replay') return replayItem(work, existing.record);
  }
  if (work.caller.role === 'guest') return denied(ctx.requestId);
  const itemRes = requireItemEdit(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const row = itemRes.item;

  let destProject: string | null = null;
  if (parsed.value.projectId !== null) {
    const id = parseUuid(parsed.value.projectId);
    if (!id) return invalidField(ctx.requestId, '/projectId');
    destProject = id;
  }
  let destTeam: string | null = null;
  if (parsed.value.teamId !== null) {
    const id = parseUuid(parsed.value.teamId);
    if (!id) return invalidField(ctx.requestId, '/teamId');
    destTeam = id;
  }
  if (destProject !== null) {
    const projectError = requireProjectRead(work, destProject, true);
    if (projectError) return projectError;
  }
  if (destTeam !== null) {
    const teamError = requireTeamExists(work, destTeam);
    if (teamError) return teamError;
  }
  if (row.isArchived || row.version !== parsed.value.expectedVersion) return conflict(ctx.requestId);
  let hasChildren = false;
  for (const other of work.state.items.values()) {
    if (other.parentId === row.id) {
      hasChildren = true;
      break;
    }
  }
  if ((row.parentId ?? null) !== null || hasChildren) return conflict(ctx.requestId);
  const assigneeError = row.assigneeId
    ? validateAssignee(work, row.assigneeId, destProject, '/projectId')
    : null;
  if (assigneeError) return assigneeError;
  for (const release of work.state.releases.values()) {
    if (release.status === 'planned' && release.itemIds.includes(row.id)) return conflict(ctx.requestId);
  }

  const now = ctx.store.nowIso();
  for (const sprint of work.state.sprints.values()) {
    if (sprint.itemIds.includes(row.id)) {
      sprint.itemIds = sprint.itemIds.filter((id) => id !== row.id);
    }
  }
  for (const links of work.state.projectLinks.values()) {
    for (const link of links) {
      if (link.itemIds.includes(row.id)) {
        link.itemIds = link.itemIds.filter((id) => id !== row.id);
      }
    }
  }
  row.projectId = destProject;
  row.teamId = destTeam;
  if (destTeam !== null) work.state.teamDetachedItems.delete(row.id);
  row.version = parsed.value.expectedVersion + 1;
  row.updatedAt = now;
  appendHistory(
    work.extras,
    row.id,
    { actorId: work.caller.userId, event: 'moved', version: row.version, reason: null, commentId: null },
    now,
  );
  ctx.store.audit(work.caller.orgId, 'work.item_moved', 'work_item', row.id, {
    projectId: destProject,
    teamId: destTeam,
  });
  const detail = toDetail(work, row);
  if (key.key !== null) {
    storeReceipt(work.extras, work.caller.userId, 'POST', route, key.key, parsed.value, 200, detail);
  }
  return jsonResponse(detail, 200, ctx.requestId);
}

export async function handleReparentWorkItem(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parseReparentWorkItem(body.body);
  if (!parsed.ok) return invalidFields(ctx.requestId, parsed.errors);
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const key = readIdempotencyKey(ctx, false);
  if (!key.ok) return key.response;
  if (parsed.value.expectedVersion <= 0) return invalidField(ctx.requestId, '/expectedVersion');

  const route = `/work-items/${itemId.id}/reparent`;
  if (key.key !== null) {
    const existing = lookupReceipt(work.extras, work.caller.userId, 'POST', route, key.key, parsed.value);
    if (existing.kind === 'conflict') return conflict(ctx.requestId);
    if (existing.kind === 'replay') return replayItem(work, existing.record);
  }
  if (work.caller.role === 'guest') return denied(ctx.requestId);
  const itemRes = requireItemEdit(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const row = itemRes.item;
  if (row.isArchived || row.version !== parsed.value.expectedVersion) return conflict(ctx.requestId);

  let newParent: string | null = null;
  if (parsed.value.parentId !== null) {
    const id = parseUuid(parsed.value.parentId);
    if (!id) return invalidField(ctx.requestId, '/parentId');
    newParent = id;
  }
  if (newParent !== null) {
    if (row.typeKey === 'epic' || newParent === row.id) return conflict(ctx.requestId);
    const parentRes = requireItemEdit(work, newParent);
    if (!parentRes.ok) return parentRes.response;
    const parent = parentRes.item;
    if (
      parent.isArchived ||
      parent.typeKey === 'approval' ||
      parent.projectId !== row.projectId ||
      ((parent.category === 'done' || parent.category === 'declined') && parent.typeKey !== 'epic')
    ) {
      return conflict(ctx.requestId);
    }
    if (itemDepth(work.state, parent.id) + 1 + subtreeHeight(work.state, row.id) > 2) {
      return conflict(ctx.requestId);
    }
    if (waitGraphReaches(work.state, row.id, parent.id, { ignoreParentChild: row.id })) {
      return conflict(ctx.requestId);
    }
  }

  const oldParent = row.parentId ?? null;
  const now = ctx.store.nowIso();
  row.parentId = newParent;
  row.version = parsed.value.expectedVersion + 1;
  row.updatedAt = now;
  if (oldParent !== null) recomputeEpicCategory(work.state, oldParent, now);
  if (newParent !== null) recomputeEpicCategory(work.state, newParent, now);
  appendHistory(
    work.extras,
    row.id,
    { actorId: work.caller.userId, event: 'reparented', version: row.version, reason: null, commentId: null },
    now,
  );
  ctx.store.audit(work.caller.orgId, 'work.item_reparented', 'work_item', row.id, { parentId: newParent });
  const detail = toDetail(work, row);
  if (key.key !== null) {
    storeReceipt(work.extras, work.caller.userId, 'POST', route, key.key, parsed.value, 200, detail);
  }
  return jsonResponse(detail, 200, ctx.requestId);
}

export async function handleTransitionWorkItem(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parseTransitionWorkItem(body.body);
  if (!parsed.ok) return invalidFields(ctx.requestId, parsed.errors);
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const key = readIdempotencyKey(ctx, false);
  if (!key.ok) return key.response;
  if (parsed.value.expectedVersion <= 0) return invalidField(ctx.requestId, '/expectedVersion');
  const category = validateCategoryValue(parsed.value.category, '/category');
  if (!category.ok) return invalidField(ctx.requestId, '/category');
  const trimmedReason = parsed.value.reason === null ? null : trimWhitespace(parsed.value.reason);
  const reason = trimmedReason === '' ? null : trimmedReason;
  if (reason !== null && charCount(reason) > 500) return invalidField(ctx.requestId, '/reason');

  const route = `/work-items/${itemId.id}/transition`;
  if (key.key !== null) {
    const existing = lookupReceipt(work.extras, work.caller.userId, 'POST', route, key.key, parsed.value);
    if (existing.kind === 'conflict') return conflict(ctx.requestId);
    if (existing.kind === 'replay') return replayItem(work, existing.record);
  }
  const itemRes = requireItemEdit(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const row = itemRes.item;
  if (row.isArchived || row.typeKey === 'epic' || row.typeKey === 'approval' || row.version !== parsed.value.expectedVersion) {
    return conflict(ctx.requestId);
  }
  const stage = (value: string) => ['todo', 'in_progress', 'in_review', 'done'].indexOf(value);
  const from = Math.max(0, stage(row.category));
  const to = Math.max(0, stage(category.value));
  if (row.category === 'done' || row.category === 'declined') {
    if (category.value !== 'in_review') return conflict(ctx.requestId);
    if (!reason) return invalidField(ctx.requestId, '/reason');
  } else if (to > from + 1 && !(row.typeKey === 'task' && category.value === 'done')) {
    return conflict(ctx.requestId);
  }
  if (to > from && activeBlockers(work.state, row).length > 0) return conflict(ctx.requestId);

  const oldCategory = row.category;
  const now = ctx.store.nowIso();
  row.category = category.value;
  row.version = parsed.value.expectedVersion + 1;
  row.updatedAt = now;
  const transitionParent = row.parentId ?? null;
  if (transitionParent !== null) recomputeEpicCategory(work.state, transitionParent, now);
  const event =
    category.value === 'done'
      ? 'completed'
      : (oldCategory === 'done' || oldCategory === 'declined') &&
          category.value !== 'done' &&
          category.value !== 'declined'
        ? 'reopened'
        : 'transitioned';
  appendHistory(
    work.extras,
    row.id,
    { actorId: work.caller.userId, event, version: row.version, reason, commentId: null },
    now,
  );
  ctx.store.audit(work.caller.orgId, 'work.item_transitioned', 'work_item', row.id, {
    fromCategory: oldCategory,
    toCategory: category.value,
  });
  notifyWorkTransitioned(ctx.store, work.caller.orgId, work.caller.userId, row, category.value);
  const detail = toDetail(work, row);
  if (key.key !== null) {
    storeReceipt(work.extras, work.caller.userId, 'POST', route, key.key, parsed.value, 200, detail);
  }
  return jsonResponse(detail, 200, ctx.requestId);
}
