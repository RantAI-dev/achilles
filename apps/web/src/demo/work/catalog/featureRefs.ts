import type { RequestContext } from '../../handlers/auth';
import { jsonResponse, parseUuid } from '../../http';
import { conflictResponse, editFeature, notFoundResponse, readFeature } from './access';
import { hydrateFeature } from './hydrate';
import { newId, nowIso, type Schema } from './model';
import { resolveAssetByCaller } from '../resources/source';
import { replayReceipt, peekReceipt, requireIdempotencyKey, saveReceipt } from './receipt';
import { workContext, type WorkRoutes } from '../state';
import {
  defStr,
  invalidFieldResponse,
  lengthOk,
  optStr,
  pageOf,
  parsePage,
  parseQuery,
  pathUuid,
  readBody,
  reqStr,
  textWithin,
} from './validate';
import type { FieldSpec } from './validate';

const NEW_DOCUMENT_FIELDS: Record<string, FieldSpec> = {
  sourceId: reqStr,
  revision: defStr(''),
  title: defStr(''),
};
const NEW_DECISION_FIELDS: Record<string, FieldSpec> = {
  title: reqStr,
  reason: reqStr,
  supersedesId: optStr,
};

interface NewDocumentBody extends Record<string, unknown> {
  sourceId: string;
  revision: string;
  title: string;
}

interface NewDecisionBody extends Record<string, unknown> {
  title: string;
  reason: string;
  supersedesId?: string | null;
}

async function handleListDocuments(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const query = parseQuery(ctx, ['limit', 'cursor']);
  if (!query.ok) return query.response;
  const path = pathUuid(ctx, 'featureId');
  if (!path.ok) return path.response;
  const page = parsePage(ctx, query.values);
  if (!page.ok) return page.response;
  const access = readFeature(wc, ctx, path.value);
  if (!access.ok) return access.response;
  const cache = new Map<string, string | null>();
  const docs: Schema['FeatureDocument'][] = [];
  for (const doc of access.value.feature.documents) {
    let title = cache.get(doc.sourceId);
    if (title === undefined) {
      title = resolveAssetByCaller(wc.store, wc.caller, doc.sourceId)?.title ?? null;
      cache.set(doc.sourceId, title);
    }
    if (title !== null) docs.push({ ...doc, title });
  }
  return jsonResponse(pageOf(docs, (doc) => doc.id, page.page), 200, ctx.requestId);
}

async function handleAddDocument(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<NewDocumentBody>(ctx, NEW_DOCUMENT_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'featureId');
  if (!path.ok) return path.response;
  const key = requireIdempotencyKey(ctx);
  if (!key.ok) return key.response;
  const access = editFeature(wc, ctx, path.value);
  if (!access.ok) return access.response;
  const sourceId = parseUuid(body.sourceId);
  if (!sourceId) return invalidFieldResponse(ctx, '/sourceId', 'Use a valid UUID.');
  const resolved = resolveAssetByCaller(wc.store, wc.caller, sourceId);
  if (!resolved) return notFoundResponse(ctx);
  const route = `/features/${path.value}/documents`;
  const existing = peekReceipt<Schema['FeatureDocument']>(wc, route, parsed.raw, key.value);
  if (existing.status === 'conflict') return conflictResponse(ctx);
  if (existing.status === 'hit') {
    return jsonResponse({ ...existing.response, title: resolved.title }, 201, ctx.requestId);
  }
  if (!lengthOk(body.revision, 120)) return invalidFieldResponse(ctx, '/revision');
  if (!lengthOk(body.title, 200)) return invalidFieldResponse(ctx, '/title');
  const revision = body.revision.trim();
  const title = resolved.title.trim().slice(0, 200);
  const feature = access.value.feature;
  if (feature.documents.some((doc) => doc.sourceId === sourceId && doc.revision === revision)) {
    return conflictResponse(ctx);
  }
  const doc: Schema['FeatureDocument'] = {
    id: newId(),
    featureId: feature.id,
    sourceId,
    revision,
    title,
    createdBy: wc.caller.userId,
    createdAt: nowIso(),
  };
  feature.documents.push(doc);
  ctx.store.audit(wc.caller.orgId, 'work.feature_document_added', 'feature_document', doc.id, {
    featureId: feature.id,
  });
  saveReceipt(wc, route, parsed.raw, key.value, doc);
  return jsonResponse({ ...doc, title: resolved.title }, 201, ctx.requestId);
}

async function handleListDecisions(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const query = parseQuery(ctx, ['limit', 'cursor']);
  if (!query.ok) return query.response;
  const path = pathUuid(ctx, 'featureId');
  if (!path.ok) return path.response;
  const page = parsePage(ctx, query.values);
  if (!page.ok) return page.response;
  const access = readFeature(wc, ctx, path.value);
  if (!access.ok) return access.response;
  const decisions = hydrateFeature(wc, access.value.feature).decisions;
  return jsonResponse(pageOf(decisions, (decision) => decision.id, page.page), 200, ctx.requestId);
}

async function handleAddDecision(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<NewDecisionBody>(ctx, NEW_DECISION_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'featureId');
  if (!path.ok) return path.response;
  const key = requireIdempotencyKey(ctx);
  if (!key.ok) return key.response;
  const access = editFeature(wc, ctx, path.value);
  if (!access.ok) return access.response;
  const route = `/features/${path.value}/decisions`;
  const replay = replayReceipt(wc, ctx, route, parsed.raw, key.value, 201);
  if (replay) return replay;
  const title = textWithin(body.title, 200);
  if (title === null) return invalidFieldResponse(ctx, '/title', 'Use 1 to 200 characters.');
  const reason = textWithin(body.reason, 4000);
  if (reason === null) return invalidFieldResponse(ctx, '/reason', 'Use 1 to 4000 characters.');
  let supersedesId: string | null = null;
  if (body.supersedesId !== undefined && body.supersedesId !== null) {
    const parsedSupersedes = parseUuid(body.supersedesId);
    if (!parsedSupersedes) return invalidFieldResponse(ctx, '/supersedesId', 'Use a valid UUID.');
    if (!access.value.feature.decisions.some((decision) => decision.id === parsedSupersedes)) {
      return notFoundResponse(ctx);
    }
    supersedesId = parsedSupersedes;
  }
  const decision: Schema['FeatureDecision'] = {
    id: newId(),
    featureId: access.value.feature.id,
    title,
    reason,
    supersedesId,
    isSuperseded: false,
    actorId: wc.caller.userId,
    createdAt: nowIso(),
  };
  access.value.feature.decisions.push(decision);
  ctx.store.audit(wc.caller.orgId, 'work.feature_decision_recorded', 'feature_decision', decision.id, {
    featureId: access.value.feature.id,
  });
  saveReceipt(wc, route, parsed.raw, key.value, decision);
  return jsonResponse({ ...decision }, 201, ctx.requestId);
}

export const FEATURE_REF_ROUTES: WorkRoutes = [
  [
    '/v1/features/:featureId/documents',
    true,
    { GET: handleListDocuments, POST: [handleAddDocument, 'json'] },
  ],
  [
    '/v1/features/:featureId/decisions',
    true,
    { GET: handleListDecisions, POST: [handleAddDecision, 'json'] },
  ],
];
