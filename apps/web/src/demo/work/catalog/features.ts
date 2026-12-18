import type { RequestContext } from '../../handlers/auth';
import { jsonResponse, parseUuid } from '../../http';
import {
  conflictResponse,
  deniedResponse,
  editFeature,
  isActiveInternal,
  notFoundResponse,
  readFeature,
  readProduct,
  type WorkCtx,
} from './access';
import { featureSummary, hydrateFeature } from './hydrate';
import { getExtras, newId, nowIso, type Schema } from './model';
import { replayReceipt, requireIdempotencyKey, saveReceipt } from './receipt';
import { workContext, type WorkRoutes } from '../state';
import { boolQuery, defStr, defStrList, invalidFieldResponse, isIsoDate, lengthOk, optStr, optStrList, pageOf, parsePage, parseQuery, pathUuid, readBody, reqInt, reqStr, textWithin, uniqueIds, updStr } from './validate';
import type { FieldSpec } from './validate';

const NEW_FEATURE_FIELDS: Record<string, FieldSpec> = {
  name: reqStr,
  description: defStr(''),
  areaId: optStr,
  parentId: optStr,
  ownerId: optStr,
  stage: defStr('planned'),
  dependencyIds: defStrList,
};
const UPDATE_FEATURE_FIELDS: Record<string, FieldSpec> = {
  expectedVersion: reqInt,
  name: updStr,
  description: updStr,
  ownerId: updStr,
  areaId: updStr,
  parentId: optStr,
  stage: updStr,
  stageReason: updStr,
  effectiveOn: optStr,
  migrationMessage: updStr,
  dependencyIds: optStrList,
};
interface NewFeatureBody extends Record<string, unknown> {
  name: string;
  description: string;
  areaId?: string | null;
  parentId?: string | null;
  ownerId?: string | null;
  stage: string;
  dependencyIds: string[];
}

interface UpdateFeatureBody extends Record<string, unknown> {
  expectedVersion: number;
  name?: string;
  description?: string;
  ownerId?: string;
  areaId?: string;
  parentId?: string | null;
  stage?: string;
  stageReason?: string;
  effectiveOn?: string | null;
  migrationMessage?: string;
  dependencyIds?: string[];
}

function normalizeName(value: string): string {
  return value.trim().toLowerCase();
}

function ensureDefaultArea(wc: WorkCtx, productId: string): string {
  const extras = getExtras(wc.state);
  const areas = [...extras.areas.values()].filter((area) => area.productId === productId && !area.isArchived);
  const existing = areas.find((area) => area.isDefault);
  if (existing) return existing.id;
  const general = areas.find((area) => normalizeName(area.name) === 'general');
  if (general) {
    general.isDefault = true;
    general.version += 1;
    general.updatedAt = nowIso();
    return general.id;
  }
  const now = nowIso();
  const area: Schema['ProductArea'] = {
    id: newId(),
    productId,
    name: 'General',
    description: '',
    isDefault: true,
    isArchived: false,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  extras.areas.set(area.id, area);
  return area.id;
}

function siblingTaken(
  wc: WorkCtx,
  productId: string,
  areaId: string,
  parentId: string | null,
  name: string,
  excludeId?: string,
): boolean {
  const target = normalizeName(name);
  return [...wc.state.features.values()].some(
    (feature) =>
      feature.id !== excludeId &&
      feature.productId === productId &&
      feature.areaId === areaId &&
      (feature.parentId ?? null) === parentId &&
      normalizeName(feature.name) === target,
  );
}

function reachesFeature(wc: WorkCtx, startId: string, goalId: string): boolean {
  const seen = new Set<string>();
  const stack = [startId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === goalId) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    const feature = wc.state.features.get(current);
    if (feature) stack.push(...feature.dependencyIds);
  }
  return false;
}

function validateDependencyIds(
  wc: WorkCtx,
  ctx: RequestContext,
  sourceId: string,
  targets: readonly string[],
  replacing: boolean,
): Response | null {
  const source = wc.state.features.get(sourceId);
  if (replacing && source) {
    for (const targetId of source.dependencyIds) {
      const target = wc.state.features.get(targetId);
      if (target && !wc.acl.product(target.productId, false)) return conflictResponse(ctx);
    }
  }
  for (const targetId of targets) {
    if (targetId === sourceId) return conflictResponse(ctx);
    const target = wc.state.features.get(targetId);
    if (!target || !wc.acl.product(target.productId, false)) return notFoundResponse(ctx);
    if (target.stage === 'retired') return conflictResponse(ctx);
    if (reachesFeature(wc, targetId, sourceId)) return conflictResponse(ctx);
  }
  return null;
}

function stageTransitionError(
  ctx: RequestContext,
  from: string,
  to: string,
  reason: string,
  effectiveOn: string | null,
  isProductManager: boolean,
): Response | null {
  if (from === to) return null;
  const transition = `${from}->${to}`;
  if (transition === 'planned->beta' || transition === 'planned->live' || transition === 'planned->retired') {
    return null;
  }
  if (transition === 'beta->live' || transition === 'beta->deprecated' || transition === 'deprecated->retired') {
    return null;
  }
  if (transition === 'beta->planned') {
    return reason.trim() === '' ? invalidFieldResponse(ctx, '/stageReason') : null;
  }
  if (transition === 'live->deprecated') {
    if (reason.trim() === '') return invalidFieldResponse(ctx, '/stageReason');
    return effectiveOn === null ? invalidFieldResponse(ctx, '/effectiveOn') : null;
  }
  if (transition === 'deprecated->live') {
    return reason.trim() === '' ? invalidFieldResponse(ctx, '/stageReason') : null;
  }
  if (transition === 'retired->deprecated') {
    if (!isProductManager) return deniedResponse(ctx);
    return reason.trim() === '' ? invalidFieldResponse(ctx, '/stageReason') : null;
  }
  return conflictResponse(ctx);
}

function validateRetirement(wc: WorkCtx, ctx: RequestContext, featureId: string): Response | null {
  for (const other of wc.state.features.values()) {
    if (other.parentId === featureId && other.stage !== 'retired') return conflictResponse(ctx);
    if (other.id !== featureId && other.dependencyIds.includes(featureId) && other.stage !== 'retired') {
      return conflictResponse(ctx);
    }
  }
  for (const item of wc.state.items.values()) {
    if (item.featureIds.includes(featureId) && item.category !== 'done' && item.category !== 'declined') {
      return conflictResponse(ctx);
    }
  }
  for (const release of wc.state.releases.values()) {
    if (release.status !== 'planned') continue;
    for (const itemId of release.itemIds) {
      if (wc.state.items.get(itemId)?.featureIds.includes(featureId)) return conflictResponse(ctx);
    }
  }
  return null;
}

async function handleListFeatures(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const query = parseQuery(ctx, ['q', 'areaId', 'stage', 'includeRetired', 'limit', 'cursor']);
  if (!query.ok) return query.response;
  const path = pathUuid(ctx, 'productId');
  if (!path.ok) return path.response;
  const page = parsePage(ctx, query.values);
  if (!page.ok) return page.response;
  const areaRaw = query.values.get('areaId');
  let areaId: string | undefined;
  if (areaRaw !== undefined) {
    const parsed = parseUuid(areaRaw);
    if (!parsed) return invalidFieldResponse(ctx, 'areaId', 'Use a valid UUID.');
    areaId = parsed;
  }
  const stage = query.values.get('stage');
  if (stage !== undefined && !['planned', 'beta', 'live', 'deprecated', 'retired'].includes(stage)) {
    return invalidFieldResponse(ctx, 'stage');
  }
  const include = boolQuery(ctx, query.values, 'includeRetired');
  if (!include.ok) return include.response;
  const product = readProduct(wc, ctx, path.value);
  if (!product.ok) return product.response;
  const includeRetired = include.value === true || stage === 'retired';
  const q = (query.values.get('q') ?? '').trim().toLowerCase();
  const rows = [...wc.state.features.values()]
    .filter((feature) => feature.productId === path.value)
    .filter((feature) => (areaId === undefined ? true : feature.areaId === areaId))
    .filter((feature) => (stage === undefined ? true : feature.stage === stage))
    .filter((feature) => includeRetired || feature.stage !== 'retired')
    .filter(
      (feature) =>
        q === '' ||
        feature.name.toLowerCase().includes(q) ||
        feature.description.toLowerCase().includes(q),
    )
    .map(featureSummary);
  return jsonResponse(pageOf(rows, (row) => row.id, page.page), 200, ctx.requestId);
}

async function handleCreateFeature(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<NewFeatureBody>(ctx, NEW_FEATURE_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'productId');
  if (!path.ok) return path.response;
  const key = requireIdempotencyKey(ctx);
  if (!key.ok) return key.response;
  const product = readProduct(wc, ctx, path.value);
  if (!product.ok) return product.response;
  const manage = product.value;
  if (wc.acl.guest || (!wc.acl.admin && manage.ownerId !== wc.caller.userId)) {
    return deniedResponse(ctx);
  }
  if (manage.isArchived) return conflictResponse(ctx);
  const route = `/products/${path.value}/features`;
  const replay = replayReceipt(wc, ctx, route, parsed.raw, key.value, 201);
  if (replay) return replay;

  const name = textWithin(body.name, 120);
  if (name === null) return invalidFieldResponse(ctx, '/name', 'Use 1 to 120 characters.');
  if (!lengthOk(body.description, 4000)) return invalidFieldResponse(ctx, '/description');
  if (!['planned', 'beta', 'live'].includes(body.stage)) return invalidFieldResponse(ctx, '/stage');
  let ownerId = manage.ownerId;
  if (body.ownerId !== undefined && body.ownerId !== null) {
    const parsedOwner = parseUuid(body.ownerId);
    if (!parsedOwner || !isActiveInternal(wc, ctx, parsedOwner)) {
      return invalidFieldResponse(ctx, '/ownerId');
    }
    ownerId = parsedOwner;
  }
  let areaId: string;
  if (body.areaId !== undefined && body.areaId !== null) {
    const parsedArea = parseUuid(body.areaId);
    if (!parsedArea) return invalidFieldResponse(ctx, '/areaId', 'Use a valid UUID.');
    const area = getExtras(wc.state).areas.get(parsedArea);
    if (!area) return notFoundResponse(ctx);
    if (area.productId !== path.value || area.isArchived) return conflictResponse(ctx);
    areaId = area.id;
  } else {
    areaId = ensureDefaultArea(wc, path.value);
  }
  let parentId: string | null = null;
  if (body.parentId !== undefined && body.parentId !== null) {
    const parsedParent = parseUuid(body.parentId);
    if (!parsedParent) return invalidFieldResponse(ctx, '/parentId', 'Use a valid UUID.');
    const parent = wc.state.features.get(parsedParent);
    if (!parent) return notFoundResponse(ctx);
    if (
      parent.productId !== path.value ||
      parent.areaId !== areaId ||
      parent.parentId !== null ||
      parent.stage === 'retired'
    ) {
      return conflictResponse(ctx);
    }
    parentId = parent.id;
  }
  const deps = uniqueIds(ctx, body.dependencyIds, '/dependencyIds', 100);
  if (!deps.ok) return deps.response;
  const id = newId();
  const dependencyError = validateDependencyIds(wc, ctx, id, deps.value, false);
  if (dependencyError) return dependencyError;
  if (siblingTaken(wc, path.value, areaId, parentId, name)) return conflictResponse(ctx);
  const now = nowIso();
  const feature: Schema['FeatureDetail'] = {
    id,
    productId: path.value,
    areaId,
    parentId,
    ownerId,
    name,
    description: body.description.trim(),
    stage: body.stage,
    stageReason: '',
    effectiveOn: null,
    migrationMessage: '',
    version: 1,
    createdAt: now,
    updatedAt: now,
    subfeatureIds: [],
    dependencyIds: [...deps.value],
    usedByIds: [],
    linkedWorkItemIds: [],
    documents: [],
    decisions: [],
  };
  wc.state.features.set(id, feature);
  ctx.store.audit(wc.caller.orgId, 'work.feature_created', 'feature', id, { productId: path.value });
  const result = hydrateFeature(wc, feature);
  saveReceipt(wc, route, parsed.raw, key.value, result);
  return jsonResponse(result, 201, ctx.requestId);
}

async function handleGetFeature(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const path = pathUuid(ctx, 'featureId');
  if (!path.ok) return path.response;
  const access = readFeature(wc, ctx, path.value);
  if (!access.ok) return access.response;
  return jsonResponse(hydrateFeature(wc, access.value.feature), 200, ctx.requestId);
}

async function handleUpdateFeature(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<UpdateFeatureBody>(ctx, UPDATE_FEATURE_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'featureId');
  if (!path.ok) return path.response;
  if (body.expectedVersion < 1) return invalidFieldResponse(ctx, '/expectedVersion');
  const access = editFeature(wc, ctx, path.value);
  if (!access.ok) return access.response;
  const { feature, isProductManager } = access.value;
  if (feature.version !== body.expectedVersion) return conflictResponse(ctx);

  const nextName = body.name !== undefined ? textWithin(body.name, 120) : feature.name;
  if (nextName === null) return invalidFieldResponse(ctx, '/name', 'Use 1 to 120 characters.');
  let nextDescription = feature.description;
  if (body.description !== undefined) {
    if (!lengthOk(body.description, 4000)) return invalidFieldResponse(ctx, '/description');
    nextDescription = body.description.trim();
  }
  let nextOwner = feature.ownerId;
  if (body.ownerId !== undefined) {
    const parsedOwner = parseUuid(body.ownerId);
    if (!parsedOwner || !isActiveInternal(wc, ctx, parsedOwner)) {
      return invalidFieldResponse(ctx, '/ownerId');
    }
    nextOwner = parsedOwner;
  }
  let nextArea = feature.areaId;
  if (body.areaId !== undefined) {
    const parsedArea = parseUuid(body.areaId);
    if (!parsedArea) return invalidFieldResponse(ctx, '/areaId', 'Use a valid UUID.');
    const area = getExtras(wc.state).areas.get(parsedArea);
    if (!area) return notFoundResponse(ctx);
    if (area.productId !== feature.productId || area.isArchived) return conflictResponse(ctx);
    nextArea = area.id;
  }
  let nextParent: string | null = feature.parentId ?? null;
  if (body.parentId !== undefined) {
    if (body.parentId === null) nextParent = null;
    else {
      const parsedParent = parseUuid(body.parentId);
      if (!parsedParent) return invalidFieldResponse(ctx, '/parentId', 'Use a valid UUID.');
      nextParent = parsedParent;
    }
  }
  if (nextParent === feature.id) return conflictResponse(ctx);
  if (nextParent !== null) {
    if ([...wc.state.features.values()].some((other) => other.parentId === feature.id)) {
      return conflictResponse(ctx);
    }
    const parent = wc.state.features.get(nextParent);
    if (!parent) return notFoundResponse(ctx);
    if (
      parent.productId !== feature.productId ||
      parent.areaId !== nextArea ||
      parent.parentId !== null ||
      parent.stage === 'retired'
    ) {
      return conflictResponse(ctx);
    }
  }
  const nextStage = body.stage !== undefined ? body.stage : feature.stage;
  if (!['planned', 'beta', 'live', 'deprecated', 'retired'].includes(nextStage)) {
    return invalidFieldResponse(ctx, '/stage');
  }
  let nextReason = feature.stageReason;
  if (body.stageReason !== undefined) {
    if (!lengthOk(body.stageReason, 1000)) return invalidFieldResponse(ctx, '/stageReason');
    nextReason = body.stageReason.trim();
  }
  let nextEffective = feature.effectiveOn ?? null;
  if (body.effectiveOn !== undefined) {
    if (body.effectiveOn === null) nextEffective = null;
    else {
      if (!isIsoDate(body.effectiveOn)) return invalidFieldResponse(ctx, '/effectiveOn');
      nextEffective = body.effectiveOn;
    }
  }
  let nextMigration = feature.migrationMessage;
  if (body.migrationMessage !== undefined) {
    if (!lengthOk(body.migrationMessage, 1000)) return invalidFieldResponse(ctx, '/migrationMessage');
    nextMigration = body.migrationMessage.trim();
  }
  const transitionError = stageTransitionError(
    ctx,
    feature.stage,
    nextStage,
    nextReason,
    nextEffective,
    isProductManager,
  );
  if (transitionError) return transitionError;
  if (nextStage === 'retired' && feature.stage !== 'retired') {
    const retirementError = validateRetirement(wc, ctx, feature.id);
    if (retirementError) return retirementError;
  }
  let nextDeps: string[] | undefined;
  if (body.dependencyIds !== undefined) {
    const deps = uniqueIds(ctx, body.dependencyIds, '/dependencyIds', 100);
    if (!deps.ok) return deps.response;
    const dependencyError = validateDependencyIds(wc, ctx, feature.id, deps.value, true);
    if (dependencyError) return dependencyError;
    nextDeps = deps.value;
  }
  if (siblingTaken(wc, feature.productId, nextArea, nextParent, nextName, feature.id)) {
    return conflictResponse(ctx);
  }
  const oldArea = feature.areaId;
  feature.name = nextName;
  feature.description = nextDescription;
  feature.ownerId = nextOwner;
  feature.areaId = nextArea;
  feature.parentId = nextParent;
  feature.stage = nextStage;
  feature.stageReason = nextReason;
  feature.effectiveOn = nextEffective;
  feature.migrationMessage = nextMigration;
  feature.version += 1;
  feature.updatedAt = nowIso();
  if (nextDeps !== undefined) feature.dependencyIds = [...nextDeps];
  if (nextArea !== oldArea && nextParent === null) {
    for (const child of wc.state.features.values()) {
      if (child.parentId === feature.id) {
        child.areaId = nextArea;
        child.version += 1;
        child.updatedAt = feature.updatedAt;
      }
    }
  }
  ctx.store.audit(wc.caller.orgId, 'work.feature_updated', 'feature', feature.id, {
    stage: nextStage,
  });
  return jsonResponse(hydrateFeature(wc, feature), 200, ctx.requestId);
}

export const FEATURE_ROUTES: WorkRoutes = [
  ['/v1/products/:productId/features', true, { GET: handleListFeatures, POST: [handleCreateFeature, 'json'] }],
  ['/v1/features/:featureId', true, { GET: handleGetFeature, PATCH: [handleUpdateFeature, 'json'] }],
];
