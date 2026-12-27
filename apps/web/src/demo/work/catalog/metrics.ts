import type { RequestContext } from '../../handlers/auth';
import { jsonResponse, parseUuid } from '../../http';
import {
  conflictResponse,
  contributeProduct,
  deniedResponse,
  isActiveInternal,
  manageProduct,
  notFoundResponse,
  projectForMetric,
} from './access';
import {
  canReadGoal,
  canReadMetric,
  canWriteMetricObservation,
  findGoalForKeyResult,
  hydrateMetric,
} from './hydrate';
import { getExtras, newId, nowIso, type MetricRecord, type Schema } from './model';
import { replayReceipt, requireIdempotencyKey, saveReceipt } from './receipt';
import { workContext, type WorkRoutes } from '../state';
import {
  defStr,
  invalidFieldResponse,
  isIsoDate,
  lengthOk,
  optStr,
  pageOf,
  parsePage,
  parseQuery,
  pathUuid,
  readBody,
  reqNum,
  reqStr,
  textWithin,
  uuidQuery,
} from './validate';
import type { FieldSpec } from './validate';

const NEW_METRIC_FIELDS: Record<string, FieldSpec> = {
  name: reqStr,
  unit: reqStr,
  direction: reqStr,
  baseline: reqNum,
  target: reqNum,
  ownerId: optStr,
  windowLabel: defStr(''),
  reviewOn: optStr,
  sourceKind: defStr('manual'),
  sourceRef: optStr,
  featureId: optStr,
  projectId: optStr,
  keyResultId: optStr,
  releaseId: optStr,
};
const NEW_OBSERVATION_FIELDS: Record<string, FieldSpec> = {
  value: reqNum,
  observedOn: reqStr,
  sourceKind: defStr('manual'),
  sourceRef: optStr,
  learning: defStr(''),
  supersedesId: optStr,
};

interface NewMetricBody extends Record<string, unknown> {
  name: string;
  unit: string;
  direction: string;
  baseline: number;
  target: number;
  ownerId?: string | null;
  windowLabel: string;
  reviewOn?: string | null;
  sourceKind: string;
  sourceRef?: string | null;
  featureId?: string | null;
  projectId?: string | null;
  keyResultId?: string | null;
  releaseId?: string | null;
}

interface NewObservationBody extends Record<string, unknown> {
  value: number;
  observedOn: string;
  sourceKind: string;
  sourceRef?: string | null;
  learning: string;
  supersedesId?: string | null;
}

function validateUnitValue(
  ctx: RequestContext,
  unit: string,
  value: number,
  field: string,
): Response | null {
  if (!Number.isFinite(value)) return invalidFieldResponse(ctx, field);
  if (unit === 'proportion_percent') {
    if (value < 0 || value > 100) return invalidFieldResponse(ctx, field);
    return null;
  }
  if (unit === 'count' || unit === 'days' || unit === 'hours') {
    if (value < 0) return invalidFieldResponse(ctx, field);
    return null;
  }
  if (unit === 'number' || unit === 'percent' || unit === 'currency') return null;
  return invalidFieldResponse(ctx, '/unit');
}

function optionalUuidField(
  ctx: RequestContext,
  raw: string | null | undefined,
  field: string,
): { ok: true; value: string | null } | { ok: false; response: Response } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  const id = parseUuid(raw);
  if (!id) return { ok: false, response: invalidFieldResponse(ctx, field, 'Use a valid UUID.') };
  return { ok: true, value: id };
}

async function handleListMetrics(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const query = parseQuery(ctx, ['featureId', 'projectId', 'keyResultId', 'limit', 'cursor']);
  if (!query.ok) return query.response;
  const page = parsePage(ctx, query.values);
  if (!page.ok) return page.response;
  const featureId = uuidQuery(ctx, query.values, 'featureId');
  if (!featureId.ok) return featureId.response;
  const projectId = uuidQuery(ctx, query.values, 'projectId');
  if (!projectId.ok) return projectId.response;
  const keyResultId = uuidQuery(ctx, query.values, 'keyResultId');
  if (!keyResultId.ok) return keyResultId.response;
  const rows = [...getExtras(wc.state).metrics.values()]
    .filter((metric) => featureId.value === undefined || metric.featureId === featureId.value)
    .filter((metric) => projectId.value === undefined || metric.projectId === projectId.value)
    .filter((metric) => keyResultId.value === undefined || metric.keyResultId === keyResultId.value)
    .filter((metric) => canReadMetric(wc, metric))
    .map((metric) => hydrateMetric(wc, metric));
  return jsonResponse(pageOf(rows, (row) => row.id, page.page), 200, ctx.requestId);
}

async function handleCreateMetric(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<NewMetricBody>(ctx, NEW_METRIC_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const key = requireIdempotencyKey(ctx);
  if (!key.ok) return key.response;
  if (wc.acl.guest) return deniedResponse(ctx);
  const featureId = optionalUuidField(ctx, body.featureId, '/featureId');
  if (!featureId.ok) return featureId.response;
  const projectId = optionalUuidField(ctx, body.projectId, '/projectId');
  if (!projectId.ok) return projectId.response;
  const keyResultId = optionalUuidField(ctx, body.keyResultId, '/keyResultId');
  if (!keyResultId.ok) return keyResultId.response;
  const ownerCount =
    Number(featureId.value !== null) + Number(projectId.value !== null) + Number(keyResultId.value !== null);
  if (ownerCount !== 1) return invalidFieldResponse(ctx, '/featureId');
  const releaseId = optionalUuidField(ctx, body.releaseId, '/releaseId');
  if (!releaseId.ok) return releaseId.response;
  if (releaseId.value !== null && featureId.value === null) {
    return invalidFieldResponse(ctx, '/releaseId');
  }
  if (featureId.value !== null) {
    const feature = wc.state.features.get(featureId.value);
    if (!feature) return notFoundResponse(ctx);
    const product = wc.state.products.get(feature.productId);
    if (!product || !wc.acl.product(product.id, false)) return notFoundResponse(ctx);
    if (feature.ownerId !== wc.caller.userId) {
      const imported = manageProduct(wc, ctx, feature.productId);
      if (!imported.ok) return imported.response;
    } else {
      const imported = contributeProduct(wc, ctx, feature.productId);
      if (!imported.ok) return imported.response;
    }
    if (releaseId.value !== null) {
      const release = wc.state.releases.get(releaseId.value);
      if (!release) return notFoundResponse(ctx);
      if (release.productId !== feature.productId) return conflictResponse(ctx);
      const includesFeature =
        release.status === 'released'
          ? (release.snapshot?.features.some((row) => row.featureId === feature.id) ?? false)
          : release.itemIds.some((itemId) =>
              wc.state.items.get(itemId)?.featureIds.includes(feature.id),
            );
      if (!includesFeature) return conflictResponse(ctx);
    }
  } else if (projectId.value !== null) {
    const project = projectForMetric(wc, ctx, projectId.value);
    if (!project.ok) return project.response;
  } else if (keyResultId.value !== null) {
    const goal = findGoalForKeyResult(wc.state, keyResultId.value);
    if (!goal || !canReadGoal(wc, goal)) return notFoundResponse(ctx);
    if (wc.acl.guest || (goal.ownerId !== wc.caller.userId && !wc.acl.admin)) {
      return deniedResponse(ctx);
    }
    if (goal.status === 'closed') return conflictResponse(ctx);
  }
  const extras = getExtras(wc.state);
  const route = '/metrics';
  const replay = replayReceipt(wc, ctx, route, parsed.raw, key.value, 201);
  if (replay) return replay;

  const name = textWithin(body.name, 160);
  if (name === null) return invalidFieldResponse(ctx, '/name', 'Use 1 to 160 characters.');
  if (body.direction !== 'higher_is_better' && body.direction !== 'lower_is_better') {
    return invalidFieldResponse(ctx, '/direction');
  }
  const baselineError = validateUnitValue(ctx, body.unit, body.baseline, '/baseline');
  if (baselineError) return baselineError;
  const targetError = validateUnitValue(ctx, body.unit, body.target, '/target');
  if (targetError) return targetError;
  if (!lengthOk(body.windowLabel, 120)) return invalidFieldResponse(ctx, '/windowLabel');
  if (body.sourceKind !== 'manual' && body.sourceKind !== 'base') {
    return invalidFieldResponse(ctx, '/sourceKind');
  }
  if (body.sourceRef !== undefined && body.sourceRef !== null && !lengthOk(body.sourceRef, 200)) {
    return invalidFieldResponse(ctx, '/sourceRef');
  }
  let reviewOn: string | null = null;
  if (body.reviewOn !== undefined && body.reviewOn !== null) {
    if (!isIsoDate(body.reviewOn)) return invalidFieldResponse(ctx, '/reviewOn');
    reviewOn = body.reviewOn;
  }
  let ownerId = wc.caller.userId;
  if (body.ownerId !== undefined && body.ownerId !== null) {
    const resolved = parseUuid(body.ownerId);
    if (!resolved || !isActiveInternal(wc, ctx, resolved)) {
      return invalidFieldResponse(ctx, '/ownerId');
    }
    ownerId = resolved;
  }
  const now = nowIso();
  const metric: MetricRecord = {
    id: newId(),
    name,
    unit: body.unit,
    direction: body.direction,
    baseline: body.baseline,
    target: body.target,
    ownerId,
    windowLabel: body.windowLabel.trim(),
    reviewOn,
    sourceKind: body.sourceKind,
    sourceRef: body.sourceRef ?? null,
    featureId: featureId.value,
    projectId: projectId.value,
    keyResultId: keyResultId.value,
    releaseId: releaseId.value,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  extras.metrics.set(metric.id, metric);
  ctx.store.audit(wc.caller.orgId, 'work.metric_created', 'metric', metric.id);
  const result = hydrateMetric(wc, metric);
  saveReceipt(wc, route, parsed.raw, key.value, result);
  return jsonResponse(result, 201, ctx.requestId);
}

async function handleGetMetric(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const path = pathUuid(ctx, 'metricId');
  if (!path.ok) return path.response;
  const metric = getExtras(wc.state).metrics.get(path.value);
  if (!metric || !canReadMetric(wc, metric)) return notFoundResponse(ctx);
  return jsonResponse(hydrateMetric(wc, metric), 200, ctx.requestId);
}

async function handleListObservations(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const query = parseQuery(ctx, ['limit', 'cursor']);
  if (!query.ok) return query.response;
  const path = pathUuid(ctx, 'metricId');
  if (!path.ok) return path.response;
  const page = parsePage(ctx, query.values);
  if (!page.ok) return page.response;
  const metric = getExtras(wc.state).metrics.get(path.value);
  if (!metric || !canReadMetric(wc, metric)) return notFoundResponse(ctx);
  const rows = [...getExtras(wc.state).observations.values()]
    .filter((row) => row.metricId === metric.id)
    .map((row) => ({ ...row }));
  return jsonResponse(pageOf(rows, (row) => row.id, page.page), 200, ctx.requestId);
}

async function handleRecordObservation(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<NewObservationBody>(ctx, NEW_OBSERVATION_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'metricId');
  if (!path.ok) return path.response;
  const key = requireIdempotencyKey(ctx);
  if (!key.ok) return key.response;
  const extras = getExtras(wc.state);
  const metric = extras.metrics.get(path.value);
  if (!metric || !canReadMetric(wc, metric)) return notFoundResponse(ctx);
  if (!canWriteMetricObservation(wc, metric)) return deniedResponse(ctx);
  if (metric.projectId !== null) {
    const project = wc.state.projects.get(metric.projectId);
    if (project?.state === 'archived') return conflictResponse(ctx);
  } else if (metric.featureId !== null) {
    const feature = wc.state.features.get(metric.featureId);
    const product = feature ? wc.state.products.get(feature.productId) : undefined;
    if (product?.isArchived) return conflictResponse(ctx);
  } else if (metric.keyResultId !== null) {
    const goal = findGoalForKeyResult(wc.state, metric.keyResultId);
    if (goal?.status === 'closed') return conflictResponse(ctx);
  }
  const route = `/metrics/${path.value}/observations`;
  const replay = replayReceipt(wc, ctx, route, parsed.raw, key.value, 201);
  if (replay) return replay;
  const valueError = validateUnitValue(ctx, metric.unit, body.value, '/value');
  if (valueError) return valueError;
  if (!isIsoDate(body.observedOn)) return invalidFieldResponse(ctx, '/observedOn');
  if (body.sourceKind !== 'manual' && body.sourceKind !== 'base') {
    return invalidFieldResponse(ctx, '/sourceKind');
  }
  if (body.sourceRef !== undefined && body.sourceRef !== null && !lengthOk(body.sourceRef, 200)) {
    return invalidFieldResponse(ctx, '/sourceRef');
  }
  if (!lengthOk(body.learning, 4000)) return invalidFieldResponse(ctx, '/learning');
  let supersedesId: string | null = null;
  if (body.supersedesId !== undefined && body.supersedesId !== null) {
    const parsedSupersedes = parseUuid(body.supersedesId);
    if (!parsedSupersedes) return invalidFieldResponse(ctx, '/supersedesId', 'Use a valid UUID.');
    const existing = extras.observations.get(parsedSupersedes);
    if (!existing || existing.metricId !== metric.id) return notFoundResponse(ctx);
    supersedesId = parsedSupersedes;
  }
  const observation: Schema['MetricObservation'] = {
    id: newId(),
    metricId: metric.id,
    value: body.value,
    observedOn: body.observedOn,
    recordedAt: nowIso(),
    sourceKind: body.sourceKind,
    sourceRef: body.sourceRef ?? null,
    recordedBy: wc.caller.userId,
    learning: body.learning.trim(),
    supersedesId,
  };
  extras.observations.set(observation.id, observation);
  ctx.store.audit(wc.caller.orgId, 'metric.recorded', 'metric_observation', observation.id, {
    metricId: metric.id,
  });
  saveReceipt(wc, route, parsed.raw, key.value, observation);
  return jsonResponse({ ...observation }, 201, ctx.requestId);
}

export const METRIC_ROUTES: WorkRoutes = [
  ['/v1/metrics', true, { GET: handleListMetrics, POST: [handleCreateMetric, 'json'] }],
  ['/v1/metrics/:metricId', true, { GET: handleGetMetric }],
  [
    '/v1/metrics/:metricId/observations',
    true,
    { GET: handleListObservations, POST: [handleRecordObservation, 'json'] },
  ],
];
