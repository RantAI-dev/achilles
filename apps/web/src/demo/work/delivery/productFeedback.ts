import type { RequestContext } from '../../handlers/auth';
import { parseUuid } from '../../http';
import { getExtras, newId, nowIso, type OpportunityRecord, type Schema } from '../catalog/model';
import {
  audit,
  conflict,
  invalidField,
  isPlainObject,
  notFound,
  type DeliveryContext,
} from './shared';
import type { ServiceRequestInput } from './requestState';

export interface ResolvedFeedbackProduct {
  productId: string;
  opportunityId: string | null;
}

function truncateChars(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join('');
}

function evidenceSourceKind(raw: string | null): string {
  switch (raw) {
    case 'chat':
    case 'mail':
    case 'meeting':
      return raw;
    case 'docs':
      return 'doc';
    default:
      return 'manual';
  }
}

function resolveOpportunityId(
  d: DeliveryContext,
  ctx: RequestContext,
  answers: Record<string, unknown>,
  productId: string
): string | null | Response {
  const raw = answers.opportunityId;
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') return invalidField(ctx, '/answers/opportunityId');
  if (raw.trim() === '') return null;
  const opportunityId = parseUuid(raw);
  if (!opportunityId) return invalidField(ctx, '/answers/opportunityId');
  const opportunity = getExtras(d.state).opportunities.get(opportunityId);
  if (!opportunity || opportunity.productId !== productId) return notFound(ctx);
  return opportunity.id;
}

export function resolveFeedbackProduct(
  d: DeliveryContext,
  ctx: RequestContext,
  input: ServiceRequestInput
): { ok: true; value: ResolvedFeedbackProduct } | { ok: false; response: Response } {
  if (!isPlainObject(input.answers)) return { ok: false, response: invalidField(ctx, '/answers') };
  const rawProductId = input.answers.productId;
  if (typeof rawProductId !== 'string') {
    return { ok: false, response: invalidField(ctx, '/answers/productId') };
  }
  const productId = parseUuid(rawProductId);
  if (!productId) return { ok: false, response: invalidField(ctx, '/answers/productId') };
  const product = d.state.products.get(productId);
  if (!product || !d.acl.product(productId, false)) {
    return { ok: false, response: notFound(ctx) };
  }
  if (product.isArchived) return { ok: false, response: conflict(ctx) };
  const opportunityId = resolveOpportunityId(d, ctx, input.answers, productId);
  if (opportunityId instanceof Response) return { ok: false, response: opportunityId };
  return { ok: true, value: { productId, opportunityId } };
}

export function redactFeedbackAnswers(d: DeliveryContext, answers: unknown): unknown {
  if (!isPlainObject(answers) || typeof answers.productId !== 'string') return answers;
  const productId = parseUuid(answers.productId);
  if (!productId || d.acl.product(productId, false)) return answers;
  const rest = { ...answers };
  delete rest.productId;
  delete rest.productName;
  delete rest.opportunityId;
  return rest;
}

export function recordFeedbackDiscovery(
  d: DeliveryContext,
  ctx: RequestContext,
  input: {
    requestId: string;
    requestNumber: string;
    title: string;
    description: string;
    priority: string;
    sourceKind: string | null;
    sourceId: string | null;
    productId: string;
    opportunityId: string | null;
  }
): { ok: true; opportunityId: string } | { ok: false; response: Response } {
  const extras = getExtras(d.state);
  const sourceKind = evidenceSourceKind(input.sourceKind);
  const sourceId = input.sourceId ?? input.requestId;
  if (input.opportunityId !== null) {
    const duplicate = [...extras.evidence.values()].some(
      (row) =>
        row.opportunityId === input.opportunityId &&
        row.sourceKind === sourceKind &&
        row.sourceId === sourceId
    );
    if (duplicate) return { ok: false, response: conflict(ctx) };
  }
  const now = nowIso();
  let opportunityId = input.opportunityId;
  if (opportunityId === null) {
    const sourceSummary =
      input.sourceKind !== null && input.sourceId !== null
        ? `Requests ${input.requestNumber} · ${input.sourceKind} ${input.sourceId}`
        : `Requests ${input.requestNumber}`;
    const record: OpportunityRecord = {
      id: newId(),
      productId: input.productId,
      ownerId: d.caller.userId,
      problem: input.title,
      evidenceContext: input.description.trim(),
      sourceSummary,
      priority: input.priority,
      horizon: 'next',
      stage: 'discovery',
      stageReason: '',
      rank: 0,
      resolvedReleaseId: null,
      sourceReleaseId: null,
      featureIds: [],
      projectIds: [],
      requiredItemIds: [],
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    extras.opportunities.set(record.id, record);
    opportunityId = record.id;
    audit(d, 'work.opportunity_created', 'opportunity', record.id, {
      productId: input.productId,
    });
  }
  const summarySource = input.description.trim() === '' ? input.title : input.description.trim();
  const evidence: Schema['OpportunityEvidence'] = {
    id: newId(),
    opportunityId,
    productId: input.productId,
    sourceKind,
    sourceId,
    sourceModule: 'requests',
    resourceType: 'work_request',
    resourceId: input.requestId,
    partType: null,
    partId: null,
    revisionId: null,
    senderLabel: input.requestNumber,
    summary: truncateChars(summarySource, 2000),
    actorId: d.caller.userId,
    recordedAt: now,
  };
  extras.evidence.set(evidence.id, evidence);
  audit(d, 'work.opportunity_evidence_added', 'opportunity_evidence', evidence.id, {
    opportunityId,
  });
  return { ok: true, opportunityId };
}
