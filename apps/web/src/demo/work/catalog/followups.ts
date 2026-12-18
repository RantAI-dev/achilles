import type { RequestContext } from '../../handlers/auth';
import { jsonResponse, parseUuid } from '../../http';
import {
  conflictResponse,
  contributeProduct,
  deniedResponse,
  isActiveInternal,
  notFoundResponse,
  projectLinksProduct,
  userCanReadProject,
  type WorkCtx,
} from './access';
import { canReadMetric } from './hydrate';
import { getExtras, newId, nowIso, type OpportunityRecord, type Schema } from './model';
import { replayReceipt, requireIdempotencyKey, saveReceipt } from './receipt';
import { workContext, type WorkRoutes } from '../state';
import {
  invalidFieldResponse,
  optStr,
  pathUuid,
  readBody,
  reqStr,
  textWithin,
} from './validate';
import type { FieldSpec } from './validate';

const NEW_FOLLOWUP_FIELDS: Record<string, FieldSpec> = {
  productId: optStr,
  title: reqStr,
  ownerId: optStr,
};

interface NewFollowupBody extends Record<string, unknown> {
  productId?: string | null;
  title: string;
  ownerId?: string | null;
}

function resolveOwner(
  wc: WorkCtx,
  ctx: RequestContext,
  raw: string | null | undefined,
  fallback: string,
): { ok: true; value: string } | { ok: false; response: Response } {
  if (raw === undefined || raw === null) return { ok: true, value: fallback };
  const ownerId = parseUuid(raw);
  if (!ownerId || !isActiveInternal(wc, ctx, ownerId)) {
    return { ok: false, response: invalidFieldResponse(ctx, '/ownerId') };
  }
  return { ok: true, value: ownerId };
}

async function handleCreateFollowup(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<NewFollowupBody>(ctx, NEW_FOLLOWUP_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'observationId');
  if (!path.ok) return path.response;
  const key = requireIdempotencyKey(ctx);
  if (!key.ok) return key.response;
  const extras = getExtras(wc.state);
  const observation = extras.observations.get(path.value);
  if (!observation) return notFoundResponse(ctx);
  const metric = extras.metrics.get(observation.metricId);
  if (!metric || !canReadMetric(wc, metric)) return notFoundResponse(ctx);
  if (wc.acl.guest) return deniedResponse(ctx);
  const route = `/observations/${path.value}/follow-ups`;
  const replay = replayReceipt(wc, ctx, route, parsed.raw, key.value, 201);
  if (replay) return replay;

  const title = textWithin(body.title, 160);
  if (title === null) return invalidFieldResponse(ctx, '/title', 'Use 1 to 160 characters.');
  const owner = resolveOwner(wc, ctx, body.ownerId, wc.caller.userId);
  if (!owner.ok) return owner.response;
  let explicitProduct: string | null = null;
  if (body.productId !== undefined && body.productId !== null) {
    const parsedProduct = parseUuid(body.productId);
    if (!parsedProduct) return invalidFieldResponse(ctx, '/productId', 'Use a valid UUID.');
    explicitProduct = parsedProduct;
  }
  let resolvedProduct: string | null = null;
  if (explicitProduct !== null) {
    const contribution = contributeProduct(wc, ctx, explicitProduct);
    if (!contribution.ok) return contribution.response;
    if (metric.featureId !== null) {
      const feature = wc.state.features.get(metric.featureId);
      if (!feature) return notFoundResponse(ctx);
      if (feature.productId !== explicitProduct) return conflictResponse(ctx);
    } else if (metric.projectId !== null) {
      if (!projectLinksProduct(wc.state, metric.projectId, explicitProduct)) {
        return conflictResponse(ctx);
      }
    }
    resolvedProduct = explicitProduct;
  } else if (metric.featureId !== null) {
    const feature = wc.state.features.get(metric.featureId);
    if (!feature) return notFoundResponse(ctx);
    const contribution = contributeProduct(wc, ctx, feature.productId);
    if (!contribution.ok) return contribution.response;
    resolvedProduct = feature.productId;
  } else if (metric.projectId !== null) {
    const linked = new Set<string>();
    for (const link of wc.state.projectLinks.get(metric.projectId) ?? []) {
      const product = wc.state.products.get(link.productId);
      if (product && !product.isArchived && wc.acl.product(product.id, false)) {
        linked.add(product.id);
      }
    }
    if (linked.size > 1) return invalidFieldResponse(ctx, '/productId');
    if (linked.size === 1) resolvedProduct = [...linked][0] ?? null;
  }

  const existing = [...extras.followups.values()].some((row) => {
    if (row.observationId !== observation.id) return false;
    if (resolvedProduct !== null) {
      return row.targetKind === 'opportunity' && row.productId === resolvedProduct;
    }
    return row.targetKind === 'work_item';
  });
  if (existing) return conflictResponse(ctx);
  const createdAt = nowIso();
  const followupId = newId();
  if (resolvedProduct !== null) {
    const opportunity: OpportunityRecord = {
      id: newId(),
      productId: resolvedProduct,
      ownerId: owner.value,
      problem: title,
      evidenceContext: observation.learning,
      sourceSummary: `Metric review: ${metric.name}`,
      priority: 'medium',
      horizon: 'next',
      stage: 'discovery',
      stageReason: '',
      rank: 0,
      resolvedReleaseId: null,
      sourceReleaseId: null,
      featureIds: metric.featureId !== null ? [metric.featureId] : [],
      projectIds: metric.projectId !== null ? [metric.projectId] : [],
      requiredItemIds: [],
      version: 1,
      createdAt,
      updatedAt: createdAt,
    };
    extras.opportunities.set(opportunity.id, opportunity);
    const result: Schema['ObservationFollowup'] = {
      id: followupId,
      observationId: observation.id,
      targetKind: 'opportunity',
      productId: resolvedProduct,
      opportunityId: opportunity.id,
      workItemId: null,
      createdBy: wc.caller.userId,
      createdAt,
    };
    extras.followups.set(result.id, result);
    ctx.store.audit(wc.caller.orgId, 'work.observation_followup_created', 'observation_followup', result.id, {
      targetKind: result.targetKind,
    });
    saveReceipt(wc, route, parsed.raw, key.value, result);
    return jsonResponse({ ...result }, 201, ctx.requestId);
  }
  let taskProjectId: string | null = null;
  if (metric.projectId !== null) {
    const project = wc.state.projects.get(metric.projectId);
    if (!project || !wc.acl.project(project.id, false)) return notFoundResponse(ctx);
    if (project.state !== 'active') return conflictResponse(ctx);
    if (!userCanReadProject(wc, ctx, owner.value, project.id)) {
      return conflictResponse(ctx);
    }
    taskProjectId = project.id;
  }
  const item = wc.state.createItem(title, owner.value, wc.caller.userId, taskProjectId, null, {
    description: observation.learning,
    typeKey: 'task',
    category: 'todo',
    priority: 'medium',
  });
  const result: Schema['ObservationFollowup'] = {
    id: followupId,
    observationId: observation.id,
    targetKind: 'work_item',
    productId: null,
    opportunityId: null,
    workItemId: item.id,
    createdBy: wc.caller.userId,
    createdAt,
  };
  extras.followups.set(result.id, result);
  ctx.store.audit(wc.caller.orgId, 'work.observation_followup_created', 'observation_followup', result.id, {
    targetKind: result.targetKind,
  });
  saveReceipt(wc, route, parsed.raw, key.value, result);
  return jsonResponse({ ...result }, 201, ctx.requestId);
}

export const FOLLOWUP_ROUTES: WorkRoutes = [
  ['/v1/observations/:observationId/follow-ups', true, { POST: [handleCreateFollowup, 'json'] }],
];
