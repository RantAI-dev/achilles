import type { RequestContext } from '../../handlers/auth';
import { jsonResponse, noContentResponse, parseUuid } from '../../http';
import { conflictResponse, manageProduct, notFoundResponse, readProduct } from './access';
import { getExtras, newId, nowIso, type Schema } from './model';
import { replayReceipt, requireIdempotencyKey, saveReceipt } from './receipt';
import { workContext, type WorkRoutes } from '../state';
import {
  boolQuery,
  defBool,
  defStr,
  invalidFieldResponse,
  lengthOk,
  optStr,
  pageOf,
  parsePage,
  parseQuery,
  pathUuid,
  readBody,
  reqInt,
  reqStr,
  textWithin,
} from './validate';
import type { FieldSpec } from './validate';

const NEW_AREA_FIELDS: Record<string, FieldSpec> = {
  name: reqStr,
  description: defStr(''),
  isDefault: defBool(false),
};
const UPDATE_AREA_FIELDS: Record<string, FieldSpec> = {
  expectedVersion: reqInt,
  name: optStr,
  description: optStr,
};
const MERGE_AREA_FIELDS: Record<string, FieldSpec> = {
  expectedVersion: reqInt,
  targetAreaId: reqStr,
};

interface NewAreaBody extends Record<string, unknown> {
  name: string;
  description: string;
  isDefault: boolean;
}

interface UpdateAreaBody extends Record<string, unknown> {
  expectedVersion: number;
  name?: string | null;
  description?: string | null;
}

interface MergeAreaBody extends Record<string, unknown> {
  expectedVersion: number;
  targetAreaId: string;
}

function trimmedLower(value: string): string {
  return value.trim().toLowerCase();
}

function parseExpectedVersionQuery(ctx: RequestContext): number | Response {
  const query = parseQuery(ctx, ['expectedVersion']);
  if (!query.ok) return query.response;
  const raw = query.values.get('expectedVersion');
  if (raw === undefined || !/^[+-]?\d+$/.test(raw)) {
    return invalidFieldResponse(ctx, 'expectedVersion', 'Use a whole number.');
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    return invalidFieldResponse(ctx, 'expectedVersion', 'Use a whole number.');
  }
  return parsed;
}

async function handleListAreas(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const query = parseQuery(ctx, ['limit', 'cursor', 'includeArchived']);
  if (!query.ok) return query.response;
  const path = pathUuid(ctx, 'productId');
  if (!path.ok) return path.response;
  const page = parsePage(ctx, query.values);
  if (!page.ok) return page.response;
  const include = boolQuery(ctx, query.values, 'includeArchived');
  if (!include.ok) return include.response;
  const product = readProduct(wc, ctx, path.value);
  if (!product.ok) return product.response;
  const rows = [...getExtras(wc.state).areas.values()].filter(
    (area) => area.productId === path.value && (include.value === true || !area.isArchived),
  );
  return jsonResponse(pageOf(rows, (area) => area.id, page.page), 200, ctx.requestId);
}

async function handleCreateArea(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<NewAreaBody>(ctx, NEW_AREA_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'productId');
  if (!path.ok) return path.response;
  const key = requireIdempotencyKey(ctx);
  if (!key.ok) return key.response;
  const product = manageProduct(wc, ctx, path.value);
  if (!product.ok) return product.response;
  const route = `/products/${path.value}/areas`;
  const replay = replayReceipt(wc, ctx, route, parsed.raw, key.value, 201);
  if (replay) return replay;

  const name = textWithin(body.name, 120);
  if (name === null) return invalidFieldResponse(ctx, '/name', 'Use 1 to 120 characters.');
  if (!lengthOk(body.description, 2000)) {
    return invalidFieldResponse(ctx, '/description', 'Use at most 2000 characters.');
  }
  const extras = getExtras(wc.state);
  const activeAreas = [...extras.areas.values()].filter(
    (area) => area.productId === path.value && !area.isArchived,
  );
  if (activeAreas.some((area) => trimmedLower(area.name) === trimmedLower(name))) {
    return conflictResponse(ctx);
  }
  if (body.isDefault && activeAreas.some((area) => area.isDefault)) {
    return conflictResponse(ctx);
  }
  const now = nowIso();
  const area: Schema['ProductArea'] = {
    id: newId(),
    productId: path.value,
    name,
    description: body.description.trim(),
    isDefault: body.isDefault,
    isArchived: false,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  extras.areas.set(area.id, area);
  ctx.store.audit(wc.caller.orgId, 'work.product_area_created', 'product_area', area.id, {
    productId: path.value,
  });
  saveReceipt(wc, route, parsed.raw, key.value, area);
  return jsonResponse({ ...area }, 201, ctx.requestId);
}

async function handleUpdateArea(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<UpdateAreaBody>(ctx, UPDATE_AREA_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'areaId');
  if (!path.ok) return path.response;
  if (body.expectedVersion < 1) return invalidFieldResponse(ctx, '/expectedVersion');
  const extras = getExtras(wc.state);
  const area = extras.areas.get(path.value);
  if (!area) return notFoundResponse(ctx);
  const product = manageProduct(wc, ctx, area.productId);
  if (!product.ok) return product.response;
  if (area.isArchived || area.version !== body.expectedVersion) return conflictResponse(ctx);

  const nextName =
    typeof body.name === 'string' ? textWithin(body.name, 120) : area.name;
  if (nextName === null) return invalidFieldResponse(ctx, '/name', 'Use 1 to 120 characters.');
  let nextDescription = area.description;
  if (typeof body.description === 'string') {
    if (!lengthOk(body.description, 2000)) {
      return invalidFieldResponse(ctx, '/description', 'Use at most 2000 characters.');
    }
    nextDescription = body.description.trim();
  }
  const duplicate = [...extras.areas.values()].some(
    (other) =>
      other.id !== area.id &&
      other.productId === area.productId &&
      !other.isArchived &&
      trimmedLower(other.name) === trimmedLower(nextName),
  );
  if (duplicate) return conflictResponse(ctx);
  area.name = nextName;
  area.description = nextDescription;
  area.version += 1;
  area.updatedAt = nowIso();
  ctx.store.audit(wc.caller.orgId, 'work.product_area_updated', 'product_area', area.id, {
    productId: area.productId,
  });
  return jsonResponse({ ...area }, 200, ctx.requestId);
}

async function handleDeleteArea(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const expectedVersion = parseExpectedVersionQuery(ctx);
  if (expectedVersion instanceof Response) return expectedVersion;
  const path = pathUuid(ctx, 'areaId');
  if (!path.ok) return path.response;
  if (expectedVersion < 1) return invalidFieldResponse(ctx, 'expectedVersion');
  const extras = getExtras(wc.state);
  const area = extras.areas.get(path.value);
  if (!area) return notFoundResponse(ctx);
  const product = manageProduct(wc, ctx, area.productId);
  if (!product.ok) return product.response;
  if (area.isDefault || area.isArchived || area.version !== expectedVersion) {
    return conflictResponse(ctx);
  }
  if ([...wc.state.features.values()].some((feature) => feature.areaId === area.id)) {
    return conflictResponse(ctx);
  }
  area.isArchived = true;
  area.version += 1;
  area.updatedAt = nowIso();
  ctx.store.audit(wc.caller.orgId, 'work.product_area_archived', 'product_area', area.id, {
    productId: area.productId,
  });
  return noContentResponse(ctx.requestId);
}

async function handleMergeArea(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<MergeAreaBody>(ctx, MERGE_AREA_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'areaId');
  if (!path.ok) return path.response;
  const key = requireIdempotencyKey(ctx);
  if (!key.ok) return key.response;
  if (body.expectedVersion < 1) return invalidFieldResponse(ctx, '/expectedVersion');
  const targetId = parseUuid(body.targetAreaId);
  if (!targetId) return invalidFieldResponse(ctx, '/targetAreaId', 'Use a valid UUID.');
  const extras = getExtras(wc.state);
  const source = extras.areas.get(path.value);
  if (!source) return notFoundResponse(ctx);
  const product = manageProduct(wc, ctx, source.productId);
  if (!product.ok) return product.response;
  const route = `/product-areas/${path.value}/merge`;
  const replay = replayReceipt(wc, ctx, route, parsed.raw, key.value, 200);
  if (replay) return replay;
  if (
    path.value === targetId ||
    source.isDefault ||
    source.isArchived ||
    source.version !== body.expectedVersion
  ) {
    return conflictResponse(ctx);
  }
  const target = extras.areas.get(targetId);
  if (!target) return notFoundResponse(ctx);
  if (target.productId !== source.productId || target.isArchived) return conflictResponse(ctx);

  const moving = [...wc.state.features.values()].filter(
    (feature) => feature.productId === source.productId && feature.areaId === source.id,
  );
  const targetKeys = new Set(
    [...wc.state.features.values()]
      .filter((feature) => feature.productId === source.productId && feature.areaId === target.id)
      .map((feature) => `${feature.parentId ?? 'root'}\u0000${trimmedLower(feature.name)}`),
  );
  if (moving.some((feature) => targetKeys.has(`${feature.parentId ?? 'root'}\u0000${trimmedLower(feature.name)}`))) {
    return conflictResponse(ctx);
  }
  const now = nowIso();
  for (const feature of moving) {
    feature.areaId = target.id;
    feature.version += 1;
    feature.updatedAt = now;
  }
  source.isArchived = true;
  source.version += 1;
  source.updatedAt = now;
  ctx.store.audit(wc.caller.orgId, 'work.product_area_merged', 'product_area', source.id, {
    targetAreaId: target.id,
  });
  saveReceipt(wc, route, parsed.raw, key.value, target);
  return jsonResponse({ ...target }, 200, ctx.requestId);
}

export const AREA_ROUTES: WorkRoutes = [
  ['/v1/products/:productId/areas', true, { GET: handleListAreas, POST: [handleCreateArea, 'json'] }],
  ['/v1/product-areas/:areaId', true, { PATCH: [handleUpdateArea, 'json'], DELETE: handleDeleteArea }],
  ['/v1/product-areas/:areaId/merge', true, { POST: [handleMergeArea, 'json'] }],
];
