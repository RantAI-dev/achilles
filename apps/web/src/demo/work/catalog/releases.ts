import type { RequestContext } from '../../handlers/auth';
import { jsonResponse, parseUuid } from '../../http';
import {
  conflictResponse,
  deniedResponse,
  isActiveInternal,
  itemContributesToProduct,
  manageProduct,
  notFoundResponse,
  readProduct,
  visibleItem,
  type WorkCtx,
} from './access';
import { hydrateRelease } from './hydrate';
import { getExtras, newId, nowIso, type Schema } from './model';
import { evaluateReadiness } from './releaseEval';
import { peekReceipt, replayReceipt, requireIdempotencyKey, saveReceipt } from './receipt';
import { workContext, type WorkRoutes } from '../state';
import {
  defStr,
  invalidFieldResponse,
  isIsoDate,
  lengthOk,
  optStr,
  optStrList,
  pageOf,
  parsePage,
  parseQuery,
  pathUuid,
  readBody,
  reqInt,
  reqStr,
  reqStrList,
  textWithin,
  uniqueIds,
  updStr,
} from './validate';
import type { FieldSpec } from './validate';

const NEW_RELEASE_FIELDS: Record<string, FieldSpec> = {
  name: reqStr,
  ownerId: reqStr,
  plannedOn: optStr,
  notes: defStr(''),
  itemIds: reqStrList,
  featureId: optStr,
  correctsReleaseId: optStr,
};
const UPDATE_RELEASE_FIELDS: Record<string, FieldSpec> = {
  expectedVersion: reqInt,
  name: updStr,
  ownerId: updStr,
  plannedOn: optStr,
  notes: updStr,
  itemIds: optStrList,
};
const REVIEW_RELEASE_FIELDS: Record<string, FieldSpec> = { expectedVersion: reqInt };
const CONFIRM_RELEASE_FIELDS: Record<string, FieldSpec> = {
  expectedVersion: reqInt,
  reviewToken: reqStr,
};

interface NewReleaseBody extends Record<string, unknown> {
  name: string;
  ownerId: string;
  plannedOn?: string | null;
  notes: string;
  itemIds: string[];
  featureId?: string | null;
  correctsReleaseId?: string | null;
}

interface UpdateReleaseBody extends Record<string, unknown> {
  expectedVersion: number;
  name?: string;
  ownerId?: string;
  plannedOn?: string | null;
  notes?: string;
  itemIds?: string[];
}

interface ReviewBody extends Record<string, unknown> {
  expectedVersion: number;
}

interface ConfirmBody extends Record<string, unknown> {
  expectedVersion: number;
  reviewToken: string;
}

const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const encoder = new TextEncoder();

function normalizeName(value: string): string {
  return value.trim().toLowerCase();
}

function loadRelease(
  wc: WorkCtx,
  ctx: RequestContext,
  releaseId: string,
): { ok: true; release: Schema['ReleaseDetail']; product: Schema['WorkProduct'] } | { ok: false; response: Response } {
  const release = wc.state.releases.get(releaseId);
  if (!release) return { ok: false, response: notFoundResponse(ctx) };
  const product = readProduct(wc, ctx, release.productId);
  if (!product.ok) return { ok: false, response: product.response };
  return { ok: true, release, product: product.value };
}

function manageRelease(
  wc: WorkCtx,
  ctx: RequestContext,
  release: Schema['ReleaseDetail'],
  product: Schema['WorkProduct'],
): Response | null {
  const isManager = wc.acl.admin || product.ownerId === wc.caller.userId;
  if (wc.acl.guest || (!isManager && release.ownerId !== wc.caller.userId)) {
    return deniedResponse(ctx);
  }
  if (product.isArchived) return conflictResponse(ctx);
  return null;
}

function validatePlanItems(
  wc: WorkCtx,
  ctx: RequestContext,
  productId: string,
  itemIds: readonly string[],
  requiredFeatureId: string | null,
): Response | null {
  for (const itemId of itemIds) {
    const item = visibleItem(wc, itemId);
    if (!item) return notFoundResponse(ctx);
    const projectState = item.projectId ? (wc.state.projects.get(item.projectId)?.state ?? 'active') : 'active';
    if (item.typeKey === 'epic' || projectState === 'archived') return conflictResponse(ctx);
    if (!itemContributesToProduct(wc.state, itemId, productId)) return conflictResponse(ctx);
  }
  if (requiredFeatureId !== null) {
    const feature = wc.state.features.get(requiredFeatureId);
    if (!feature || feature.productId !== productId) return notFoundResponse(ctx);
    let matched = false;
    for (const itemId of itemIds) {
      const item = wc.state.items.get(itemId);
      if (!item) continue;
      for (const linkedId of item.featureIds) {
        const linked = wc.state.features.get(linkedId);
        if (linked && (linked.id === requiredFeatureId || linked.parentId === requiredFeatureId)) {
          matched = true;
          break;
        }
      }
      if (matched) break;
    }
    if (!matched) return conflictResponse(ctx);
  }
  return null;
}

function releaseNameTaken(
  wc: WorkCtx,
  productId: string,
  name: string,
  excludeId?: string,
): boolean {
  const normalized = normalizeName(name);
  return [...wc.state.releases.values()].some(
    (release) =>
      release.id !== excludeId &&
      release.productId === productId &&
      normalizeName(release.name) === normalized,
  );
}

async function handleListReleases(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const query = parseQuery(ctx, ['status', 'limit', 'cursor']);
  if (!query.ok) return query.response;
  const path = pathUuid(ctx, 'productId');
  if (!path.ok) return path.response;
  const page = parsePage(ctx, query.values);
  if (!page.ok) return page.response;
  const status = query.values.get('status');
  if (status !== undefined && status !== 'planned' && status !== 'released') {
    return invalidFieldResponse(ctx, 'status');
  }
  const product = readProduct(wc, ctx, path.value);
  if (!product.ok) return product.response;
  const rows = [...wc.state.releases.values()]
    .filter((release) => release.productId === path.value)
    .filter((release) => status === undefined || release.status === status)
    .map((release) => hydrateRelease(wc, release));
  return jsonResponse(pageOf(rows, (row) => row.id, page.page), 200, ctx.requestId);
}

async function handleCreateRelease(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<NewReleaseBody>(ctx, NEW_RELEASE_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'productId');
  if (!path.ok) return path.response;
  const key = requireIdempotencyKey(ctx);
  if (!key.ok) return key.response;
  const product = manageProduct(wc, ctx, path.value);
  if (!product.ok) return product.response;
  const route = `/products/${path.value}/releases`;
  const replay = replayReceipt(wc, ctx, route, parsed.raw, key.value, 201);
  if (replay) return replay;

  const name = textWithin(body.name, 120);
  if (name === null) return invalidFieldResponse(ctx, '/name', 'Use 1 to 120 characters.');
  if (!lengthOk(body.notes, 4000)) return invalidFieldResponse(ctx, '/notes');
  const ownerId = parseUuid(body.ownerId);
  if (!ownerId || !isActiveInternal(wc, ctx, ownerId)) {
    return invalidFieldResponse(ctx, '/ownerId');
  }
  let plannedOn: string | null = null;
  if (body.plannedOn !== undefined && body.plannedOn !== null) {
    if (!isIsoDate(body.plannedOn)) return invalidFieldResponse(ctx, '/plannedOn');
    plannedOn = body.plannedOn;
  }
  let correctsReleaseId: string | null = null;
  if (body.correctsReleaseId !== undefined && body.correctsReleaseId !== null) {
    const parsedCorrects = parseUuid(body.correctsReleaseId);
    if (!parsedCorrects) return invalidFieldResponse(ctx, '/correctsReleaseId', 'Use a valid UUID.');
    const original = wc.state.releases.get(parsedCorrects);
    if (!original || original.productId !== path.value || original.status !== 'released') {
      return notFoundResponse(ctx);
    }
    correctsReleaseId = original.id;
  }
  let requiredFeatureId: string | null = null;
  if (body.featureId !== undefined && body.featureId !== null) {
    const parsedFeature = parseUuid(body.featureId);
    if (!parsedFeature) return invalidFieldResponse(ctx, '/featureId', 'Use a valid UUID.');
    requiredFeatureId = parsedFeature;
  }
  const itemIds = uniqueIds(ctx, body.itemIds, '/itemIds', 500);
  if (!itemIds.ok) return itemIds.response;
  const itemError = validatePlanItems(wc, ctx, path.value, itemIds.value, requiredFeatureId);
  if (itemError) return itemError;
  if (releaseNameTaken(wc, path.value, name)) return conflictResponse(ctx);

  const now = nowIso();
  const release: Schema['ReleaseDetail'] = {
    id: newId(),
    productId: path.value,
    name,
    ownerId,
    plannedOn,
    releasedAt: null,
    notes: body.notes.trim(),
    status: 'planned',
    correctsReleaseId,
    version: 1,
    itemIds: [...itemIds.value].sort(compareIds),
    featureIds: [],
    snapshot: null,
    createdAt: now,
    updatedAt: now,
  };
  wc.state.releases.set(release.id, release);
  ctx.store.audit(wc.caller.orgId, 'work.release_planned', 'release', release.id, {
    productId: path.value,
  });
  const result = hydrateRelease(wc, release);
  saveReceipt(wc, route, parsed.raw, key.value, result);
  return jsonResponse(result, 201, ctx.requestId);
}

async function handleGetRelease(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const path = pathUuid(ctx, 'releaseId');
  if (!path.ok) return path.response;
  const loaded = loadRelease(wc, ctx, path.value);
  if (!loaded.ok) return loaded.response;
  return jsonResponse(hydrateRelease(wc, loaded.release), 200, ctx.requestId);
}

async function handleUpdateRelease(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<UpdateReleaseBody>(ctx, UPDATE_RELEASE_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'releaseId');
  if (!path.ok) return path.response;
  if (body.expectedVersion < 1) return invalidFieldResponse(ctx, '/expectedVersion');
  const loaded = loadRelease(wc, ctx, path.value);
  if (!loaded.ok) return loaded.response;
  const { release, product } = loaded;
  const manageError = manageRelease(wc, ctx, release, product);
  if (manageError) return manageError;
  if (release.status !== 'planned' || release.version !== body.expectedVersion) {
    return conflictResponse(ctx);
  }
  const nextName = body.name !== undefined ? textWithin(body.name, 120) : release.name;
  if (nextName === null) return invalidFieldResponse(ctx, '/name', 'Use 1 to 120 characters.');
  let nextOwner = release.ownerId;
  if (body.ownerId !== undefined) {
    const parsedOwner = parseUuid(body.ownerId);
    if (!parsedOwner || !isActiveInternal(wc, ctx, parsedOwner)) {
      return invalidFieldResponse(ctx, '/ownerId');
    }
    nextOwner = parsedOwner;
  }
  let nextPlannedOn = release.plannedOn ?? null;
  if (body.plannedOn !== undefined) {
    if (body.plannedOn === null) nextPlannedOn = null;
    else {
      if (!isIsoDate(body.plannedOn)) return invalidFieldResponse(ctx, '/plannedOn');
      nextPlannedOn = body.plannedOn;
    }
  }
  let nextNotes = release.notes;
  if (body.notes !== undefined) {
    if (!lengthOk(body.notes, 4000)) return invalidFieldResponse(ctx, '/notes');
    nextNotes = body.notes.trim();
  }
  let nextItems: string[] | undefined;
  if (body.itemIds !== undefined) {
    for (const itemId of release.itemIds) {
      const item = wc.state.items.get(itemId);
      if (item && !wc.acl.item(itemId)) return conflictResponse(ctx);
    }
    const ids = uniqueIds(ctx, body.itemIds, '/itemIds', 500);
    if (!ids.ok) return ids.response;
    const itemError = validatePlanItems(wc, ctx, release.productId, ids.value, null);
    if (itemError) return itemError;
    nextItems = [...ids.value].sort(compareIds);
  }
  if (body.name !== undefined && releaseNameTaken(wc, release.productId, nextName, release.id)) {
    return conflictResponse(ctx);
  }
  release.name = nextName;
  release.ownerId = nextOwner;
  release.plannedOn = nextPlannedOn;
  release.notes = nextNotes;
  if (nextItems !== undefined) release.itemIds = nextItems;
  release.version += 1;
  release.updatedAt = nowIso();
  const result = hydrateRelease(wc, release);
  ctx.store.audit(wc.caller.orgId, 'work.release_updated', 'release', release.id, {
    version: result.version,
  });
  return jsonResponse(result, 200, ctx.requestId);
}

async function handleReviewRelease(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<ReviewBody>(ctx, REVIEW_RELEASE_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'releaseId');
  if (!path.ok) return path.response;
  const key = requireIdempotencyKey(ctx);
  if (!key.ok) return key.response;
  if (body.expectedVersion < 1) return invalidFieldResponse(ctx, '/expectedVersion');
  const loaded = loadRelease(wc, ctx, path.value);
  if (!loaded.ok) return loaded.response;
  const { release, product } = loaded;
  const manageError = manageRelease(wc, ctx, release, product);
  if (manageError) return manageError;
  const route = `/releases/${path.value}/review`;
  const replay = replayReceipt(wc, ctx, route, parsed.raw, key.value, 200);
  if (replay) return replay;
  if (release.status !== 'planned' || release.version !== body.expectedVersion) {
    return conflictResponse(ctx);
  }
  const evaluation = evaluateReadiness(wc, release);
  const isReady = evaluation.blockers.length === 0;
  let reviewToken: string | null = null;
  if (isReady) {
    reviewToken = `rev_${newId().replace(/-/g, '')}`;
    getExtras(wc.state).releaseReviews.set(reviewToken, {
      releaseId: release.id,
      actorId: wc.caller.userId,
      releaseVersion: release.version,
      scopeHash: evaluation.scopeHash,
      blockerCount: 0,
      consumed: false,
    });
  }
  const result: Schema['ReleaseReview'] = {
    releaseId: release.id,
    version: release.version,
    isReady,
    blockers: evaluation.blockers,
    reviewToken,
  };
  saveReceipt(wc, route, parsed.raw, key.value, result);
  return jsonResponse(result, 200, ctx.requestId);
}

async function handleConfirmRelease(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<ConfirmBody>(ctx, CONFIRM_RELEASE_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'releaseId');
  if (!path.ok) return path.response;
  const key = requireIdempotencyKey(ctx);
  if (!key.ok) return key.response;
  if (body.expectedVersion < 1) return invalidFieldResponse(ctx, '/expectedVersion');
  if (body.reviewToken.trim() === '' || encoder.encode(body.reviewToken).length > 128) {
    return invalidFieldResponse(ctx, '/reviewToken');
  }
  const loaded = loadRelease(wc, ctx, path.value);
  if (!loaded.ok) return loaded.response;
  const { release, product } = loaded;
  const manageError = manageRelease(wc, ctx, release, product);
  if (manageError) return manageError;
  const route = `/releases/${path.value}/confirm`;
  const lookup = peekReceipt<Schema['ReleaseDetail']>(wc, route, parsed.raw, key.value);
  if (lookup.status === 'conflict') return conflictResponse(ctx);
  if (lookup.status === 'hit') {
    for (const itemId of lookup.response.itemIds) {
      if (!wc.state.items.has(itemId) || !wc.acl.item(itemId)) return notFoundResponse(ctx);
    }
    return jsonResponse(lookup.response, 200, ctx.requestId);
  }
  if (release.status !== 'planned' || release.version !== body.expectedVersion) {
    return conflictResponse(ctx);
  }
  const extras = getExtras(wc.state);
  const review = extras.releaseReviews.get(body.reviewToken);
  if (
    !review ||
    review.releaseId !== release.id ||
    review.actorId !== wc.caller.userId ||
    review.releaseVersion !== body.expectedVersion ||
    review.blockerCount !== 0 ||
    review.consumed
  ) {
    return conflictResponse(ctx);
  }
  const evaluation = evaluateReadiness(wc, release);
  if (evaluation.blockers.length > 0 || evaluation.scopeHash !== review.scopeHash) {
    return conflictResponse(ctx);
  }
  review.consumed = true;
  const releasedAt = nowIso();
  const newVersion = release.version + 1;
  const items = evaluation.items.map((item) => ({ ...item }));
  const features = evaluation.features.map((feature) => ({ ...feature }));
  const decisionMap = new Map<string, Schema['ReleaseSnapshotDecision']>();
  for (const feature of evaluation.features) {
    const liveFeature = wc.state.features.get(feature.featureId);
    if (!liveFeature) continue;
    for (const decision of liveFeature.decisions) {
      decisionMap.set(decision.id, {
        decisionId: decision.id,
        featureId: decision.featureId,
        title: decision.title,
        reason: decision.reason,
        actorId: decision.actorId,
      });
    }
  }
  const decisions = [...decisionMap.values()].sort((a, b) => compareIds(a.decisionId, b.decisionId));
  const currentItemIds = new Set(items.map((item) => item.itemId));
  const allProductReleasedItems = new Set<string>();
  for (const other of wc.state.releases.values()) {
    if (other.productId !== release.productId || !other.snapshot) continue;
    for (const item of other.snapshot.items) allProductReleasedItems.add(item.itemId);
  }
  for (const itemId of currentItemIds) allProductReleasedItems.add(itemId);
  const opportunities: Schema['ReleaseSnapshotOpportunity'][] = [];
  const productOpportunities = [...extras.opportunities.values()]
    .filter((record) => record.productId === release.productId && record.stage !== 'archived')
    .sort((a, b) => compareIds(a.id, b.id));
  for (const record of productOpportunities) {
    if (record.requiredItemIds.length === 0) continue;
    if (!record.requiredItemIds.some((itemId) => currentItemIds.has(itemId))) continue;
    const allCovered = record.requiredItemIds.every((itemId) => allProductReleasedItems.has(itemId));
    const newlyResolved =
      allCovered && record.resolvedReleaseId === null && record.stage !== 'released';
    if (newlyResolved) {
      record.stage = 'released';
      record.resolvedReleaseId = release.id;
      record.version += 1;
      record.updatedAt = releasedAt;
    }
    opportunities.push({
      opportunityId: record.id,
      problem: record.problem,
      wasResolved: newlyResolved,
    });
  }
  release.status = 'released';
  release.releasedAt = releasedAt;
  release.version = newVersion;
  release.updatedAt = releasedAt;
  release.snapshot = {
    productName: product.name,
    releaseName: release.name,
    leadId: release.ownerId,
    plannedOn: release.plannedOn ?? null,
    releasedAt,
    notes: release.notes,
    releaseVersion: newVersion,
    confirmedBy: wc.caller.userId,
    items,
    features,
    decisions,
    opportunities,
  };
  ctx.store.audit(wc.caller.orgId, 'release.confirmed', 'release', release.id, {
    productId: release.productId,
    version: newVersion,
  });
  const result = hydrateRelease(wc, release);
  saveReceipt(wc, route, parsed.raw, key.value, result);
  return jsonResponse(result, 200, ctx.requestId);
}

export const RELEASE_ROUTES: WorkRoutes = [
  [
    '/v1/products/:productId/releases',
    true,
    { GET: handleListReleases, POST: [handleCreateRelease, 'json'] },
  ],
  ['/v1/releases/:releaseId', true, { GET: handleGetRelease, PATCH: [handleUpdateRelease, 'json'] }],
  ['/v1/releases/:releaseId/review', true, { POST: [handleReviewRelease, 'json'] }],
  ['/v1/releases/:releaseId/confirm', true, { POST: [handleConfirmRelease, 'json'] }],
];
