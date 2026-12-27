import {
  charLength,
  type FieldError,
  fieldError,
  jsonResponse,
  parseUuid,
} from '../../http';
import type { RequestContext } from '../../handlers/auth';
import { randomUuid } from '../../../lib/randomUuid';
import { notifyWorkAssigned } from '../../workNotifications';
import {
  conflict,
  denied,
  invalidField,
  invalidFields,
  missing,
  openWork,
  requireFeatureRead,
  requireItemEdit,
  requireItemRead,
  requireProductRead,
  validateAssignee,
  type WorkScope,
} from '../items/access';
import { readJsonBody } from '../items/bodies';
import {
  appendHistory,
  lookupReceipt,
  readIdempotencyKey,
  storeReceipt,
} from '../items/extras';
import { itemDepth } from '../items/graph';
import {
  normalizeTypeKey,
  validateDateRange,
  validateDateValue,
  validateLabelsValue,
  validatePriorityValue,
  validateTitleValue,
} from '../items/validation';
import { parseResourceRef } from './ref';
import { resolveSource } from './source';
import { getResourceExtras, type CaptureRow } from './state';
import type { Schema } from '../state';

interface ParsedDraft {
  title: string;
  typeKey: string;
  projectId: string | null;
  teamId: string | null;
  parentId: string | null;
  assigneeId: string | null;
  priority: string;
  startOn: string | null;
  dueOn: string | null;
  publishOn: string | null;
  description: string;
  acceptance: string;
  productIds: string[];
  featureIds: string[];
  labels: string[];
  fieldValues: Record<string, unknown>;
}

interface ParsedCapture {
  captureId: string;
  source: Schema['ResourceRef'];
  targetKind: string;
  draft: ParsedDraft;
}

interface StoredCaptureOutcome {
  result: Schema['CaptureResult'];
  created: boolean;
}

const CAPTURE_KEYS = new Set(['captureId', 'source', 'targetKind', 'draft']);
const DRAFT_KEYS = new Set([
  'title',
  'typeKey',
  'projectId',
  'teamId',
  'parentId',
  'assigneeId',
  'priority',
  'startOn',
  'dueOn',
  'publishOn',
  'description',
  'acceptance',
  'productIds',
  'featureIds',
  'labels',
  'fieldValues',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseDraft(
  raw: unknown,
  ctx: RequestContext,
): { ok: true; value: ParsedDraft } | { ok: false; response: Response } {
  if (!isRecord(raw)) return { ok: false, response: invalidField(ctx.requestId, '/draft') };
  const errors: FieldError[] = [];
  for (const key of Object.keys(raw)) {
    if (!DRAFT_KEYS.has(key)) {
      errors.push(fieldError(`/draft/${key}`, 'unknown_field', `Unknown field "${key}".`));
    }
  }
  const reqString = (key: string): string => {
    if (!(key in raw)) {
      errors.push(fieldError(`/draft/${key}`, 'required', `${key} is required.`));
      return '';
    }
    if (typeof raw[key] !== 'string') {
      errors.push(fieldError(`/draft/${key}`, 'invalid_type', `${key} must be a string.`));
      return '';
    }
    return raw[key] as string;
  };
  const optString = (key: string): string | null => {
    if (!(key in raw) || raw[key] === null) return null;
    if (typeof raw[key] !== 'string') {
      errors.push(fieldError(`/draft/${key}`, 'invalid_type', `${key} must be a string or null.`));
      return null;
    }
    return raw[key] as string;
  };
  const stringArray = (key: string): string[] => {
    if (!(key in raw)) return [];
    const value = raw[key];
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
      errors.push(fieldError(`/draft/${key}`, 'invalid_type', `${key} must be an array of strings.`));
      return [];
    }
    return [...(value as string[])];
  };
  const title = reqString('title');
  const typeKey = reqString('typeKey');
  const projectId = optString('projectId');
  const teamId = optString('teamId');
  const parentId = optString('parentId');
  const assigneeId = optString('assigneeId');
  let priority = 'medium';
  if ('priority' in raw) {
    if (typeof raw.priority !== 'string') {
      errors.push(fieldError('/draft/priority', 'invalid_type', 'priority must be a string.'));
    } else {
      priority = raw.priority;
    }
  }
  const startOn = optString('startOn');
  const dueOn = optString('dueOn');
  const publishOn = optString('publishOn');
  let description = '';
  if ('description' in raw) {
    if (typeof raw.description !== 'string') {
      errors.push(fieldError('/draft/description', 'invalid_type', 'description must be a string.'));
    } else description = raw.description;
  }
  let acceptance = '';
  if ('acceptance' in raw) {
    if (typeof raw.acceptance !== 'string') {
      errors.push(fieldError('/draft/acceptance', 'invalid_type', 'acceptance must be a string.'));
    } else acceptance = raw.acceptance;
  }
  const productIds = stringArray('productIds');
  const featureIds = stringArray('featureIds');
  const labels = stringArray('labels');
  let fieldValues: Record<string, unknown> = {};
  if ('fieldValues' in raw) {
    if (!isRecord(raw.fieldValues)) {
      errors.push(fieldError('/draft/fieldValues', 'invalid_type', 'fieldValues must be an object.'));
    } else fieldValues = { ...raw.fieldValues };
  }
  if (errors.length > 0) return { ok: false, response: invalidFields(ctx.requestId, errors) };
  return {
    ok: true,
    value: {
      title,
      typeKey,
      projectId,
      teamId,
      parentId,
      assigneeId,
      priority,
      startOn,
      dueOn,
      publishOn,
      description,
      acceptance,
      productIds,
      featureIds,
      labels,
      fieldValues,
    },
  };
}

function parseCaptureBody(
  ctx: RequestContext,
  body: Record<string, unknown>,
): { ok: true; value: ParsedCapture } | { ok: false; response: Response } {
  const errors: FieldError[] = [];
  for (const key of Object.keys(body)) {
    if (!CAPTURE_KEYS.has(key)) {
      errors.push(fieldError(`/${key}`, 'unknown_field', `Unknown field "${key}".`));
    }
  }
  const captureId = typeof body.captureId === 'string' ? body.captureId : '';
  if (typeof body.captureId !== 'string') {
    errors.push(fieldError('/captureId', 'invalid_type', 'captureId must be a string.'));
  }
  const targetKind = typeof body.targetKind === 'string' ? body.targetKind : '';
  if (typeof body.targetKind !== 'string') {
    errors.push(fieldError('/targetKind', 'invalid_type', 'targetKind must be a string.'));
  }
  if (errors.length > 0) return { ok: false, response: invalidFields(ctx.requestId, errors) };
  const sourceRes = parseResourceRef(body.source, '/source', ctx.requestId);
  if (!sourceRes.ok) return { ok: false, response: sourceRes.response };
  const draftRes = parseDraft(body.draft, ctx);
  if (!draftRes.ok) return { ok: false, response: draftRes.response };
  return {
    ok: true,
    value: { captureId, source: sourceRes.value, targetKind, draft: draftRes.value },
  };
}

function descriptorForItem(work: WorkScope, targetId: string): Schema['CaptureResult'] | null {
  const itemRes = requireItemRead(work, targetId);
  if (!itemRes.ok) return null;
  const item = itemRes.item;
  return {
    targetKind: 'work_item',
    targetId: item.id,
    key: item.key,
    title: item.title,
    version: item.version,
  };
}

function dedupIds(raw: string[]): string[] | null {
  if (raw.length > 200) return null;
  const out: string[] = [];
  for (const value of raw) {
    const id = parseUuid(value);
    if (!id) return null;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export async function handleCreateCapture(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parseCaptureBody(ctx, body.body);
  if (!parsed.ok) return parsed.response;
  const input = parsed.value;
  const source = input.source;
  const resolved = resolveSource(work, source);
  if (!resolved) return missing(ctx.requestId);
  const key = readIdempotencyKey(ctx, true);
  if (!key.ok) return key.response;
  const idempotencyKey = key.key ?? '';
  const captureUuid = parseUuid(input.captureId);
  if (!captureUuid) return invalidField(ctx.requestId, '/captureId');
  if (input.targetKind !== 'work_item') return invalidField(ctx.requestId, '/targetKind');

  const route = '/work-captures';
  const existingReceipt = lookupReceipt(
    work.extras,
    work.caller.userId,
    'POST',
    route,
    idempotencyKey,
    input,
  );
  if (existingReceipt.kind === 'conflict') return conflict(ctx.requestId);
  if (existingReceipt.kind === 'replay') {
    const outcome = JSON.parse(existingReceipt.record.bodyJson) as StoredCaptureOutcome;
    const itemRes = requireItemRead(work, outcome.result.targetId);
    if (!itemRes.ok) return itemRes.response;
    return jsonResponse(outcome.result, outcome.created ? 201 : 200, ctx.requestId);
  }
  if (work.caller.role === 'guest') return denied(ctx.requestId);

  const extras = getResourceExtras(work.state);
  const priorCapture = extras.captures.get(captureUuid);
  if (priorCapture) {
    const result = descriptorForItem(work, priorCapture.targetId);
    if (!result) return missing(ctx.requestId);
    const outcome: StoredCaptureOutcome = { result, created: false };
    storeReceipt(work.extras, work.caller.userId, 'POST', route, idempotencyKey, input, 200, outcome);
    return jsonResponse(result, 200, ctx.requestId);
  }
  if (
    source.sourceModule === 'meetings' &&
    source.resourceType === 'meeting' &&
    source.partType === 'action_item' &&
    source.partId !== null
  ) {
    const priorMatches = [...extras.captures.values()]
      .filter(
        (row) =>
          row.source.sourceModule === 'meetings' &&
          row.source.resourceType === 'meeting' &&
          row.source.resourceId === source.resourceId &&
          row.source.partType === 'action_item' &&
          row.source.partId === source.partId,
      )
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const priorAction of priorMatches) {
      const result = descriptorForItem(work, priorAction.targetId);
      if (!result) continue;
      const outcome: StoredCaptureOutcome = { result, created: false };
      storeReceipt(work.extras, work.caller.userId, 'POST', route, idempotencyKey, input, 200, outcome);
      return jsonResponse(result, 200, ctx.requestId);
    }
  }

  const draft = input.draft;
  const title = validateTitleValue(draft.title, '/draft/title');
  if (!title.ok) return invalidField(ctx.requestId, title.error.field);
  const typeKey = normalizeTypeKey(draft.typeKey, '/draft/typeKey');
  if (!typeKey.ok) return invalidField(ctx.requestId, typeKey.error.field);
  const priority = validatePriorityValue(draft.priority, '/draft/priority');
  if (!priority.ok) return invalidField(ctx.requestId, priority.error.field);
  if (charLength(draft.description) > 20_000) return invalidField(ctx.requestId, '/draft/description');
  if (charLength(draft.acceptance) > 10_000) return invalidField(ctx.requestId, '/draft/acceptance');
  for (const [value, field] of [
    [draft.startOn, '/draft/startOn'],
    [draft.dueOn, '/draft/dueOn'],
    [draft.publishOn, '/draft/publishOn'],
  ] as const) {
    if (value !== null) {
      const checked = validateDateValue(value, field);
      if (!checked.ok) return invalidField(ctx.requestId, field);
    }
  }
  const rangeError = validateDateRange(draft.startOn, draft.dueOn, '/draft/dueOn');
  if (rangeError) return invalidField(ctx.requestId, rangeError.field);
  const labels = validateLabelsValue(draft.labels, '/draft/labels');
  if (!labels.ok) return invalidField(ctx.requestId, labels.error.field);

  let projectId: string | null = null;
  if (draft.projectId !== null) {
    projectId = parseUuid(draft.projectId);
    if (!projectId) return invalidField(ctx.requestId, '/draft/projectId');
  }
  let teamId: string | null = null;
  if (draft.teamId !== null) {
    teamId = parseUuid(draft.teamId);
    if (!teamId) return invalidField(ctx.requestId, '/draft/teamId');
  }
  let parentId: string | null = null;
  if (draft.parentId !== null) {
    parentId = parseUuid(draft.parentId);
    if (!parentId) return invalidField(ctx.requestId, '/draft/parentId');
  }
  let assigneeId: string | null = null;
  if (draft.assigneeId !== null) {
    assigneeId = parseUuid(draft.assigneeId);
    if (!assigneeId) return invalidField(ctx.requestId, '/draft/assigneeId');
  }
  const productIds = dedupIds(draft.productIds);
  if (!productIds) return invalidField(ctx.requestId, '/draft/productIds');
  const featureIds = dedupIds(draft.featureIds);
  if (!featureIds) return invalidField(ctx.requestId, '/draft/featureIds');

  if (projectId !== null) {
    const project = work.state.projects.get(projectId);
    if (!project || !work.acl.project(projectId)) return missing(ctx.requestId);
    if (project.state !== 'active') return conflict(ctx.requestId);
  }
  if (teamId !== null) {
    const team = ctx.store.teams.get(teamId);
    if (!team || team.orgId !== work.caller.orgId) return missing(ctx.requestId);
  }
  if (assigneeId !== null) {
    const assigneeError = validateAssignee(work, assigneeId, projectId, '/draft/assigneeId');
    if (assigneeError) return assigneeError;
  }
  if (parentId !== null) {
    if (typeKey.value === 'epic') return conflict(ctx.requestId);
    const parentRes = requireItemEdit(work, parentId);
    if (!parentRes.ok) return parentRes.response;
    const parent = parentRes.item;
    if (
      parent.isArchived ||
      parent.typeKey === 'approval' ||
      parent.projectId !== projectId ||
      ((parent.category === 'done' || parent.category === 'declined') && parent.typeKey !== 'epic') ||
      itemDepth(work.state, parent.id) > 1
    ) {
      return conflict(ctx.requestId);
    }
  }
  for (const productId of productIds) {
    const productError = requireProductRead(work, productId, false);
    if (productError) return productError;
  }
  for (const featureId of featureIds) {
    const featureError = requireFeatureRead(work, featureId, false);
    if (featureError) return featureError;
  }

  const now = ctx.store.nowIso();
  const row = work.state.createItem(title.value, assigneeId, work.caller.userId, projectId, teamId, {
    typeKey: typeKey.value,
    category: 'todo',
    priority: priority.value,
    description: draft.description,
    acceptance: draft.acceptance,
    startOn: draft.startOn,
    dueOn: draft.dueOn,
    publishOn: draft.publishOn,
    publishedAt: null,
    labels: labels.value,
    fieldValues: { ...draft.fieldValues },
    productIds,
    featureIds,
    parentId,
    isArchived: false,
    duplicateOfId: null,
    watcherIds: [],
    blockedByIds: [],
    blockingIds: [],
    relatedIds: [],
    checklist: [],
  });
  const linkId = randomUuid();
  extras.links.set(linkId, {
    id: linkId,
    itemId: row.id,
    relation: 'origin',
    source: {
      sourceModule: source.sourceModule,
      resourceType: source.resourceType,
      resourceId: source.resourceId,
      partType: source.partType ?? null,
      partId: source.partId ?? null,
      revisionId: source.revisionId ?? null,
    },
    createdBy: work.caller.userId,
    createdAt: now,
    removedAt: null,
  });
  const captureRow: CaptureRow = {
    id: randomUuid(),
    captureId: captureUuid,
    source: source,
    targetKind: 'work_item',
    targetId: row.id,
    sourceActionId: source.partId ?? null,
    status: 'committed',
    requestedBy: work.caller.userId,
    createdAt: now,
  };
  extras.captures.set(captureUuid, captureRow);
  appendHistory(
    work.extras,
    row.id,
    {
      actorId: work.caller.userId,
      event: 'captured',
      version: 1,
      reason: null,
      commentId: null,
    },
    now,
  );
  ctx.store.audit(work.caller.orgId, 'work.captured', 'work_item', row.id, {
    captureId: captureUuid,
    linkId,
    sourceModule: source.sourceModule,
    resourceType: source.resourceType,
    resourceId: source.resourceId,
  });
  if (row.assigneeId !== null) {
    notifyWorkAssigned(ctx.store, work.caller.orgId, work.caller.userId, row);
  }
  const result: Schema['CaptureResult'] = {
    targetKind: 'work_item',
    targetId: row.id,
    key: row.key,
    title: row.title,
    version: row.version,
  };
  const outcome: StoredCaptureOutcome = { result, created: true };
  storeReceipt(work.extras, work.caller.userId, 'POST', route, idempotencyKey, input, 201, outcome);
  return jsonResponse(result, 201, ctx.requestId);
}
