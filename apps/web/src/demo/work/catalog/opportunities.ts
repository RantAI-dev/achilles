import type { RequestContext } from '../../handlers/auth';
import { jsonResponse, parseUuid } from '../../http';
import {
  conflictResponse,
  contributeProduct,
  deniedResponse,
  editableItem,
  isActiveInternal,
  notFoundResponse,
  readProduct,
  readProject,
  visibleItem,
  type WorkCtx,
} from './access';
import { hydrateOpportunity } from './hydrate';
import { getExtras, newId, nowIso, type OpportunityRecord, type Schema } from './model';
import { replayReceipt, requireIdempotencyKey, saveReceipt } from './receipt';
import { itemContributesToProduct } from './access';
import { workContext, type WorkRoutes, type WorkItem } from '../state';
import {
  boolQuery,
  defBool,
  defStr,
  defStrList,
  invalidFieldResponse,
  lengthOk,
  optStr,
  optStrList,
  pageOf,
  parsePage,
  parseQuery,
  pathUuid,
  rankInt,
  rankIntOpt,
  readBody,
  reqInt,
  reqStr,
  textWithin,
  uniqueIds,
  updStr,
} from './validate';
import type { FieldSpec } from './validate';

const NEW_RANK: FieldSpec = { ...rankInt, hasDefault: true, defaultValue: 0 };
const NEW_OPP_FIELDS: Record<string, FieldSpec> = {
  problem: reqStr,
  evidenceContext: defStr(''),
  sourceSummary: defStr(''),
  ownerId: optStr,
  priority: defStr('medium'),
  horizon: defStr('next'),
  rank: NEW_RANK,
  featureIds: defStrList,
  projectIds: defStrList,
  requiredItemIds: defStrList,
  sourceReleaseId: optStr,
  ensureDirectProductLinks: defBool(false),
};
const UPDATE_OPP_FIELDS: Record<string, FieldSpec> = {
  expectedVersion: reqInt,
  problem: updStr,
  evidenceContext: updStr,
  sourceSummary: updStr,
  ownerId: updStr,
  priority: updStr,
  horizon: updStr,
  stage: updStr,
  stageReason: updStr,
  rank: rankIntOpt,
  featureIds: optStrList,
  projectIds: optStrList,
  requiredItemIds: optStrList,
  ensureDirectProductLinks: defBool(false),
};
const NEW_EVIDENCE_FIELDS: Record<string, FieldSpec> = {
  sourceKind: reqStr,
  sourceId: optStr,
  sourceModule: optStr,
  resourceType: optStr,
  resourceId: optStr,
  partType: optStr,
  partId: optStr,
  revisionId: optStr,
  senderLabel: defStr(''),
  summary: reqStr,
};

interface NewOpportunityBody extends Record<string, unknown> {
  problem: string;
  evidenceContext: string;
  sourceSummary: string;
  ownerId?: string | null;
  priority: string;
  horizon: string;
  rank?: number;
  featureIds: string[];
  projectIds: string[];
  requiredItemIds: string[];
  sourceReleaseId?: string | null;
  ensureDirectProductLinks: boolean;
}

interface UpdateOpportunityBody extends Record<string, unknown> {
  expectedVersion: number;
  problem?: string;
  evidenceContext?: string;
  sourceSummary?: string;
  ownerId?: string;
  priority?: string;
  horizon?: string;
  stage?: string;
  stageReason?: string;
  rank?: number;
  featureIds?: string[];
  projectIds?: string[];
  requiredItemIds?: string[];
  ensureDirectProductLinks: boolean;
}

interface NewEvidenceBody extends Record<string, unknown> {
  sourceKind: string;
  sourceId?: string | null;
  sourceModule?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
  partType?: string | null;
  partId?: string | null;
  revisionId?: string | null;
  senderLabel: string;
  summary: string;
}

function validateFeatures(wc: WorkCtx, ctx: RequestContext, productId: string, ids: readonly string[]): Response | null {
  for (const featureId of ids) {
    const feature = wc.state.features.get(featureId);
    if (!feature) return notFoundResponse(ctx);
    if (feature.productId !== productId || feature.stage === 'retired') return conflictResponse(ctx);
  }
  return null;
}

function validateProjects(wc: WorkCtx, ctx: RequestContext, ids: readonly string[]): Response | null {
  for (const projectId of ids) {
    const project = readProject(wc, ctx, projectId);
    if (!project.ok) return project.response;
  }
  return null;
}

function validateRequiredItems(
  wc: WorkCtx,
  ctx: RequestContext,
  productId: string,
  ids: readonly string[],
  ensureDirect: boolean,
): { ok: true; additions: WorkItem[] } | { ok: false; response: Response } {
  const additions: WorkItem[] = [];
  for (const itemId of ids) {
    const item = visibleItem(wc, itemId);
    if (!item) return { ok: false, response: notFoundResponse(ctx) };
    const projectState = item.projectId ? (wc.state.projects.get(item.projectId)?.state ?? 'active') : 'active';
    if (item.typeKey === 'epic' || projectState === 'archived') {
      return { ok: false, response: conflictResponse(ctx) };
    }
    if (!itemContributesToProduct(wc.state, itemId, productId)) {
      if (!ensureDirect) return { ok: false, response: conflictResponse(ctx) };
      const edit = editableItem(wc, ctx, item);
      if (!edit.ok) return { ok: false, response: edit.response };
      if (!item.productIds.includes(productId)) additions.push(item);
    }
  }
  return { ok: true, additions };
}

function applyAdditions(additions: readonly WorkItem[], productId: string): void {
  for (const item of additions) {
    if (!item.productIds.includes(productId)) item.productIds.push(productId);
  }
}

function hiddenProjectLink(wc: WorkCtx, record: OpportunityRecord): boolean {
  return record.projectIds.some((id) => {
    const project = wc.state.projects.get(id);
    return project !== undefined && !wc.acl.project(id, false);
  });
}

function hiddenItemLink(wc: WorkCtx, record: OpportunityRecord): boolean {
  return record.requiredItemIds.some((id) => {
    const item = wc.state.items.get(id);
    return item !== undefined && !wc.acl.item(id);
  });
}

async function handleListOpportunities(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const query = parseQuery(ctx, ['stage', 'horizon', 'featureId', 'includeArchived', 'limit', 'cursor']);
  if (!query.ok) return query.response;
  const path = pathUuid(ctx, 'productId');
  if (!path.ok) return path.response;
  const page = parsePage(ctx, query.values);
  if (!page.ok) return page.response;
  const stage = query.values.get('stage');
  if (
    stage !== undefined &&
    !['discovery', 'in_delivery', 'needs_relink', 'released', 'deferred', 'archived'].includes(stage)
  ) {
    return invalidFieldResponse(ctx, 'stage');
  }
  const horizon = query.values.get('horizon');
  if (horizon !== undefined && !['now', 'next', 'later'].includes(horizon)) {
    return invalidFieldResponse(ctx, 'horizon');
  }
  const featureRaw = query.values.get('featureId');
  let featureId: string | undefined;
  if (featureRaw !== undefined) {
    const parsed = parseUuid(featureRaw);
    if (!parsed) return invalidFieldResponse(ctx, 'featureId', 'Use a valid UUID.');
    featureId = parsed;
  }
  const include = boolQuery(ctx, query.values, 'includeArchived');
  if (!include.ok) return include.response;
  const product = readProduct(wc, ctx, path.value);
  if (!product.ok) return product.response;
  const includeArchived = include.value === true || stage === 'archived';
  const rows: Schema['Opportunity'][] = [];
  for (const record of getExtras(wc.state).opportunities.values()) {
    if (record.productId !== path.value) continue;
    if (horizon !== undefined && record.horizon !== horizon) continue;
    if (!includeArchived && record.stage === 'archived') continue;
    if (featureId !== undefined && !record.featureIds.includes(featureId)) continue;
    if (stage !== undefined) {
      const sameDelivery =
        (stage === 'in_delivery' || stage === 'needs_relink') &&
        (record.stage === 'in_delivery' || record.stage === 'needs_relink');
      if (record.stage !== stage && !sameDelivery) continue;
    }
    const hydrated = hydrateOpportunity(wc, record);
    if (stage !== undefined && hydrated.stage !== stage) continue;
    rows.push(hydrated);
  }
  return jsonResponse(pageOf(rows, (row) => row.id, page.page), 200, ctx.requestId);
}

async function handleCreateOpportunity(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<NewOpportunityBody>(ctx, NEW_OPP_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'productId');
  if (!path.ok) return path.response;
  const key = requireIdempotencyKey(ctx);
  if (!key.ok) return key.response;
  const contribution = contributeProduct(wc, ctx, path.value);
  if (!contribution.ok) return contribution.response;
  const route = `/products/${path.value}/opportunities`;
  const replay = replayReceipt(wc, ctx, route, parsed.raw, key.value, 201);
  if (replay) return replay;

  const problem = textWithin(body.problem, 2000);
  if (problem === null) return invalidFieldResponse(ctx, '/problem', 'Use 1 to 2000 characters.');
  if (!lengthOk(body.evidenceContext, 4000)) return invalidFieldResponse(ctx, '/evidenceContext');
  if (!lengthOk(body.sourceSummary, 500)) return invalidFieldResponse(ctx, '/sourceSummary');
  if (!['low', 'medium', 'high', 'urgent'].includes(body.priority)) {
    return invalidFieldResponse(ctx, '/priority');
  }
  if (!['now', 'next', 'later'].includes(body.horizon)) return invalidFieldResponse(ctx, '/horizon');
  let ownerId = wc.caller.userId;
  if (body.ownerId !== undefined && body.ownerId !== null) {
    const parsedOwner = parseUuid(body.ownerId);
    if (!parsedOwner || !isActiveInternal(wc, ctx, parsedOwner)) {
      return invalidFieldResponse(ctx, '/ownerId');
    }
    ownerId = parsedOwner;
  }
  let sourceReleaseId: string | null = null;
  if (body.sourceReleaseId !== undefined && body.sourceReleaseId !== null) {
    const parsedRelease = parseUuid(body.sourceReleaseId);
    if (!parsedRelease) return invalidFieldResponse(ctx, '/sourceReleaseId', 'Use a valid UUID.');
    const release = wc.state.releases.get(parsedRelease);
    if (!release || release.productId !== path.value) return notFoundResponse(ctx);
    sourceReleaseId = release.id;
  }
  const featureIds = uniqueIds(ctx, body.featureIds, '/featureIds', 100);
  if (!featureIds.ok) return featureIds.response;
  const projectIds = uniqueIds(ctx, body.projectIds, '/projectIds', 100);
  if (!projectIds.ok) return projectIds.response;
  const itemIds = uniqueIds(ctx, body.requiredItemIds, '/requiredItemIds', 200);
  if (!itemIds.ok) return itemIds.response;
  const featureError = validateFeatures(wc, ctx, path.value, featureIds.value);
  if (featureError) return featureError;
  const projectError = validateProjects(wc, ctx, projectIds.value);
  if (projectError) return projectError;
  const required = validateRequiredItems(
    wc,
    ctx,
    path.value,
    itemIds.value,
    body.ensureDirectProductLinks,
  );
  if (!required.ok) return required.response;

  const now = nowIso();
  const record: OpportunityRecord = {
    id: newId(),
    productId: path.value,
    ownerId,
    problem,
    evidenceContext: body.evidenceContext.trim(),
    sourceSummary: body.sourceSummary.trim(),
    priority: body.priority,
    horizon: body.horizon,
    stage: itemIds.value.length === 0 ? 'discovery' : 'in_delivery',
    stageReason: '',
    rank: typeof body.rank === 'number' ? body.rank : 0,
    resolvedReleaseId: null,
    sourceReleaseId,
    featureIds: [...featureIds.value],
    projectIds: [...projectIds.value],
    requiredItemIds: [...itemIds.value],
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  getExtras(wc.state).opportunities.set(record.id, record);
  applyAdditions(required.additions, path.value);
  ctx.store.audit(wc.caller.orgId, 'work.opportunity_created', 'opportunity', record.id, {
    productId: path.value,
  });
  const result = hydrateOpportunity(wc, record);
  saveReceipt(wc, route, parsed.raw, key.value, result);
  return jsonResponse(result, 201, ctx.requestId);
}

async function handleGetOpportunity(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const path = pathUuid(ctx, 'opportunityId');
  if (!path.ok) return path.response;
  const record = getExtras(wc.state).opportunities.get(path.value);
  if (!record) return notFoundResponse(ctx);
  const product = readProduct(wc, ctx, record.productId);
  if (!product.ok) return product.response;
  return jsonResponse(hydrateOpportunity(wc, record), 200, ctx.requestId);
}

async function handleUpdateOpportunity(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<UpdateOpportunityBody>(ctx, UPDATE_OPP_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'opportunityId');
  if (!path.ok) return path.response;
  if (body.expectedVersion < 1) return invalidFieldResponse(ctx, '/expectedVersion');
  const record = getExtras(wc.state).opportunities.get(path.value);
  if (!record) return notFoundResponse(ctx);
  const product = readProduct(wc, ctx, record.productId);
  if (!product.ok) return product.response;
  const isManager = wc.acl.admin || product.value.ownerId === wc.caller.userId;
  if (wc.acl.guest || (!isManager && record.ownerId !== wc.caller.userId)) {
    return deniedResponse(ctx);
  }
  if (product.value.isArchived || record.version !== body.expectedVersion) {
    return conflictResponse(ctx);
  }
  if (record.stage === 'released' && body.requiredItemIds !== undefined) {
    return conflictResponse(ctx);
  }
  const nextProblem = body.problem !== undefined ? textWithin(body.problem, 2000) : record.problem;
  if (nextProblem === null) return invalidFieldResponse(ctx, '/problem', 'Use 1 to 2000 characters.');
  let nextContext = record.evidenceContext;
  if (body.evidenceContext !== undefined) {
    if (!lengthOk(body.evidenceContext, 4000)) return invalidFieldResponse(ctx, '/evidenceContext');
    nextContext = body.evidenceContext.trim();
  }
  let nextSource = record.sourceSummary;
  if (body.sourceSummary !== undefined) {
    if (!lengthOk(body.sourceSummary, 500)) return invalidFieldResponse(ctx, '/sourceSummary');
    nextSource = body.sourceSummary.trim();
  }
  let nextOwner = record.ownerId;
  if (body.ownerId !== undefined) {
    const parsedOwner = parseUuid(body.ownerId);
    if (!parsedOwner || !isActiveInternal(wc, ctx, parsedOwner)) {
      return invalidFieldResponse(ctx, '/ownerId');
    }
    nextOwner = parsedOwner;
  }
  if (body.priority !== undefined && !['low', 'medium', 'high', 'urgent'].includes(body.priority)) {
    return invalidFieldResponse(ctx, '/priority');
  }
  if (body.horizon !== undefined && !['now', 'next', 'later'].includes(body.horizon)) {
    return invalidFieldResponse(ctx, '/horizon');
  }
  let nextReason = record.stageReason;
  if (body.stageReason !== undefined) {
    if (!lengthOk(body.stageReason, 1000)) return invalidFieldResponse(ctx, '/stageReason');
    nextReason = body.stageReason.trim();
  }
  const nextRank = typeof body.rank === 'number' ? body.rank : record.rank;

  let nextFeatures: string[] | undefined;
  if (body.featureIds !== undefined) {
    const ids = uniqueIds(ctx, body.featureIds, '/featureIds', 100);
    if (!ids.ok) return ids.response;
    const error = validateFeatures(wc, ctx, record.productId, ids.value);
    if (error) return error;
    nextFeatures = ids.value;
  }
  let nextProjects: string[] | undefined;
  if (body.projectIds !== undefined) {
    if (hiddenProjectLink(wc, record)) return conflictResponse(ctx);
    const ids = uniqueIds(ctx, body.projectIds, '/projectIds', 100);
    if (!ids.ok) return ids.response;
    const error = validateProjects(wc, ctx, ids.value);
    if (error) return error;
    nextProjects = ids.value;
  }
  let nextItems: string[] | undefined;
  let additions: WorkItem[] = [];
  let itemCountChanged: number | undefined;
  if (body.requiredItemIds !== undefined) {
    if (hiddenItemLink(wc, record)) return conflictResponse(ctx);
    const ids = uniqueIds(ctx, body.requiredItemIds, '/requiredItemIds', 200);
    if (!ids.ok) return ids.response;
    const required = validateRequiredItems(
      wc,
      ctx,
      record.productId,
      ids.value,
      body.ensureDirectProductLinks,
    );
    if (!required.ok) return required.response;
    nextItems = ids.value;
    additions = required.additions;
    itemCountChanged = ids.value.length;
  }
  let nextStage = record.stage;
  if (body.stage !== undefined) {
    if (body.stage === 'released') return conflictResponse(ctx);
    if (!['discovery', 'in_delivery', 'deferred', 'archived'].includes(body.stage)) {
      return invalidFieldResponse(ctx, '/stage');
    }
    if (record.stage === 'released' && body.stage !== 'archived') return conflictResponse(ctx);
    if (body.stage === 'in_delivery') {
      const count = nextItems !== undefined ? nextItems.length : record.requiredItemIds.length;
      if (count === 0) return conflictResponse(ctx);
    }
    nextStage = body.stage;
  } else if (itemCountChanged !== undefined) {
    if (itemCountChanged === 0 && (record.stage === 'in_delivery' || record.stage === 'needs_relink')) {
      nextStage = 'discovery';
    } else if (itemCountChanged > 0 && (record.stage === 'discovery' || record.stage === 'needs_relink')) {
      nextStage = 'in_delivery';
    }
  }
  record.problem = nextProblem;
  record.evidenceContext = nextContext;
  record.sourceSummary = nextSource;
  record.ownerId = nextOwner;
  if (body.priority !== undefined) record.priority = body.priority;
  if (body.horizon !== undefined) record.horizon = body.horizon;
  record.stageReason = nextReason;
  record.rank = nextRank;
  record.stage = nextStage;
  if (nextFeatures !== undefined) record.featureIds = [...nextFeatures];
  if (nextProjects !== undefined) record.projectIds = [...nextProjects];
  if (nextItems !== undefined) record.requiredItemIds = [...nextItems];
  applyAdditions(additions, record.productId);
  record.version += 1;
  record.updatedAt = nowIso();
  const result = hydrateOpportunity(wc, record);
  ctx.store.audit(wc.caller.orgId, 'work.opportunity_updated', 'opportunity', record.id, {
    stage: result.stage,
  });
  return jsonResponse(result, 200, ctx.requestId);
}

async function handleListEvidence(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const query = parseQuery(ctx, ['limit', 'cursor']);
  if (!query.ok) return query.response;
  const path = pathUuid(ctx, 'opportunityId');
  if (!path.ok) return path.response;
  const page = parsePage(ctx, query.values);
  if (!page.ok) return page.response;
  const record = getExtras(wc.state).opportunities.get(path.value);
  if (!record) return notFoundResponse(ctx);
  const product = readProduct(wc, ctx, record.productId);
  if (!product.ok) return product.response;
  const rows = [...getExtras(wc.state).evidence.values()]
    .filter((row) => row.opportunityId === record.id)
    .map((row) => ({ ...row }));
  return jsonResponse(pageOf(rows, (row) => row.id, page.page), 200, ctx.requestId);
}

async function handleAddEvidence(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<NewEvidenceBody>(ctx, NEW_EVIDENCE_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'opportunityId');
  if (!path.ok) return path.response;
  const key = requireIdempotencyKey(ctx);
  if (!key.ok) return key.response;
  const record = getExtras(wc.state).opportunities.get(path.value);
  if (!record) return notFoundResponse(ctx);
  const contribution = contributeProduct(wc, ctx, record.productId);
  if (!contribution.ok) return contribution.response;
  const route = `/opportunities/${path.value}/evidence`;
  const replay = replayReceipt(wc, ctx, route, parsed.raw, key.value, 201);
  if (replay) return replay;
  if (
    !['manual', 'chat', 'mail', 'meeting', 'doc', 'wiki', 'base', 'support'].includes(body.sourceKind)
  ) {
    return invalidFieldResponse(ctx, '/sourceKind');
  }
  const summary = textWithin(body.summary, 2000);
  if (summary === null) return invalidFieldResponse(ctx, '/summary', 'Use 1 to 2000 characters.');
  if (!lengthOk(body.senderLabel, 200)) return invalidFieldResponse(ctx, '/senderLabel');
  const partType = body.partType ?? null;
  const partId = body.partId ?? null;
  if ((partType !== null) !== (partId !== null)) {
    return invalidFieldResponse(ctx, '/partType');
  }
  let resourceId: string | null = null;
  if (body.resourceId !== undefined && body.resourceId !== null) {
    const parsedResource = parseUuid(body.resourceId);
    if (!parsedResource) return invalidFieldResponse(ctx, '/resourceId', 'Use a valid UUID.');
    resourceId = parsedResource;
  }
  const rawSourceId = typeof body.sourceId === 'string' ? body.sourceId.trim() : '';
  let sourceId: string;
  if (rawSourceId !== '') {
    if (!lengthOk(rawSourceId, 128)) return invalidFieldResponse(ctx, '/sourceId');
    sourceId = rawSourceId;
  } else if (body.sourceKind === 'manual') {
    sourceId = newId();
  } else {
    return invalidFieldResponse(ctx, '/sourceId');
  }
  const extras = getExtras(wc.state);
  const duplicate = [...extras.evidence.values()].some(
    (row) =>
      row.opportunityId === record.id && row.sourceKind === body.sourceKind && row.sourceId === sourceId,
  );
  if (duplicate) return conflictResponse(ctx);
  const evidence: Schema['OpportunityEvidence'] = {
    id: newId(),
    opportunityId: record.id,
    productId: record.productId,
    sourceKind: body.sourceKind,
    sourceId,
    sourceModule: body.sourceModule ?? null,
    resourceType: body.resourceType ?? null,
    resourceId,
    partType,
    partId,
    revisionId: body.revisionId ?? null,
    senderLabel: body.senderLabel.trim(),
    summary,
    actorId: wc.caller.userId,
    recordedAt: nowIso(),
  };
  extras.evidence.set(evidence.id, evidence);
  ctx.store.audit(wc.caller.orgId, 'work.opportunity_evidence_added', 'opportunity_evidence', evidence.id, {
    opportunityId: record.id,
  });
  saveReceipt(wc, route, parsed.raw, key.value, evidence);
  return jsonResponse({ ...evidence }, 201, ctx.requestId);
}

export const OPPORTUNITY_ROUTES: WorkRoutes = [
  [
    '/v1/products/:productId/opportunities',
    true,
    { GET: handleListOpportunities, POST: [handleCreateOpportunity, 'json'] },
  ],
  [
    '/v1/opportunities/:opportunityId',
    true,
    { GET: handleGetOpportunity, PATCH: [handleUpdateOpportunity, 'json'] },
  ],
  [
    '/v1/opportunities/:opportunityId/evidence',
    true,
    { GET: handleListEvidence, POST: [handleAddEvidence, 'json'] },
  ],
];
