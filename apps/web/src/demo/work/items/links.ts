import { jsonResponse, parseUuid } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import {
  conflict,
  denied,
  invalidField,
  invalidFields,
  openWork,
  parsePathId,
  requireFeatureRead,
  requireItemEdit,
  requireItemRead,
  requireProductRead,
  type WorkScope,
} from './access';
import { parseReplaceWorkLinks, readJsonBody } from './bodies';
import { appendHistory } from './extras';
import { waitGraphReaches } from './graph';
import { toDetail } from './projection';

function parseIdList(
  ctx: RequestContext,
  values: string[],
  field: string,
): { ok: true; value: string[] } | { ok: false; response: Response } {
  if (values.length > 200) return { ok: false, response: invalidField(ctx.requestId, field) };
  const out: string[] = [];
  for (const raw of values) {
    const id = parseUuid(raw);
    if (!id) return { ok: false, response: invalidField(ctx.requestId, field) };
    if (!out.includes(id)) out.push(id);
  }
  return { ok: true, value: out };
}

function hasHiddenLinks(work: WorkScope, rowId: string): boolean {
  const row = work.state.items.get(rowId);
  if (!row) return false;
  for (const productId of row.productIds) {
    const product = work.state.products.get(productId);
    if (product && !work.acl.product(productId)) return true;
  }
  for (const featureId of row.featureIds) {
    const feature = work.state.features.get(featureId);
    if (!feature) continue;
    const product = work.state.products.get(feature.productId);
    if (product && !work.acl.product(product.id)) return true;
  }
  for (const blockerId of row.blockedByIds) {
    if (work.state.items.has(blockerId) && !work.acl.item(blockerId)) return true;
  }
  if (row.duplicateOfId && work.state.items.has(row.duplicateOfId) && !work.acl.item(row.duplicateOfId)) {
    return true;
  }
  for (const peerId of row.relatedIds) {
    if (work.state.items.has(peerId) && !work.acl.item(peerId)) return true;
  }
  for (const other of work.state.items.values()) {
    if (other.id !== rowId && other.relatedIds.includes(rowId) && !work.acl.item(other.id)) return true;
  }
  return false;
}

export async function handleReplaceWorkItemLinks(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parseReplaceWorkLinks(body.body);
  if (!parsed.ok) return invalidFields(ctx.requestId, parsed.errors);
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  if (parsed.value.expectedVersion <= 0) return invalidField(ctx.requestId, '/expectedVersion');
  if (work.caller.role === 'guest') return denied(ctx.requestId);

  const itemRes = requireItemEdit(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const row = itemRes.item;
  if (row.isArchived || row.version !== parsed.value.expectedVersion) return conflict(ctx.requestId);

  const input = parsed.value;
  const products = parseIdList(ctx, input.productIds, '/productIds');
  if (!products.ok) return products.response;
  const features = parseIdList(ctx, input.featureIds, '/featureIds');
  if (!features.ok) return features.response;
  const blockedBy = parseIdList(ctx, input.blockedByIds, '/blockedByIds');
  if (!blockedBy.ok) return blockedBy.response;
  const related = parseIdList(ctx, input.relatedIds, '/relatedIds');
  if (!related.ok) return related.response;
  let duplicateOfId: string | null = null;
  if (input.duplicateOfId !== null) {
    const parsedDup = parseUuid(input.duplicateOfId);
    if (!parsedDup) return invalidField(ctx.requestId, '/duplicateOfId');
    duplicateOfId = parsedDup;
  }

  if (
    blockedBy.value.includes(row.id) ||
    related.value.includes(row.id) ||
    duplicateOfId === row.id
  ) {
    return conflict(ctx.requestId);
  }
  if (hasHiddenLinks(work, row.id)) return conflict(ctx.requestId);

  const existingProducts = new Set(row.productIds);
  for (const productId of products.value) {
    const error = requireProductRead(work, productId, existingProducts.has(productId));
    if (error) return error;
  }
  const existingFeatures = new Set(row.featureIds);
  for (const featureId of features.value) {
    const error = requireFeatureRead(work, featureId, existingFeatures.has(featureId));
    if (error) return error;
  }

  for (const blockerId of blockedBy.value) {
    const targetRes = requireItemRead(work, blockerId);
    if (!targetRes.ok) return targetRes.response;
    if (targetRes.item.typeKey === 'epic') return conflict(ctx.requestId);
    if (
      waitGraphReaches(work.state, blockerId, row.id, { ignoreRequiresSource: row.id })
    ) {
      return conflict(ctx.requestId);
    }
  }
  for (const relatedId of related.value) {
    const peerRes = requireItemRead(work, relatedId);
    if (!peerRes.ok) return peerRes.response;
  }
  if (duplicateOfId !== null) {
    const dupRes = requireItemRead(work, duplicateOfId);
    if (!dupRes.ok) return dupRes.response;
    const targetIsDuplicate = (dupRes.item.duplicateOfId ?? null) !== null;
    let hasIncomingDuplicate = false;
    for (const other of work.state.items.values()) {
      if (other.id !== row.id && other.duplicateOfId === row.id) {
        hasIncomingDuplicate = true;
        break;
      }
    }
    if (targetIsDuplicate || hasIncomingDuplicate) return conflict(ctx.requestId);
  }

  const now = ctx.store.nowIso();
  // Removing this item's relations never removes incoming requires edges from other items.
  for (const other of work.state.items.values()) {
    if (other.id === row.id) continue;
    if (other.blockingIds.includes(row.id)) {
      other.blockingIds = other.blockingIds.filter((id) => id !== row.id);
    }
    if (other.relatedIds.includes(row.id) !== related.value.includes(other.id)) {
      other.version++;
      other.updatedAt = now;
      appendHistory(work.extras, other.id, {
        actorId: work.caller.userId, event: 'links_updated', version: other.version, reason: null, commentId: null,
      }, now);
      ctx.store.audit(work.caller.orgId, 'work.item_links_changed', 'work_item', other.id);
    }
    if (other.relatedIds.includes(row.id)) {
      other.relatedIds = other.relatedIds.filter((id) => id !== row.id);
    }
  }
  row.productIds = products.value;
  row.featureIds = features.value;
  row.blockedByIds = blockedBy.value;
  row.relatedIds = [...related.value];
  row.duplicateOfId = duplicateOfId;
  for (const blockerId of blockedBy.value) {
    const target = work.state.items.get(blockerId);
    if (target && !target.blockingIds.includes(row.id)) {
      target.blockingIds = [...target.blockingIds, row.id].sort();
    }
  }
  for (const relatedId of related.value) {
    const peer = work.state.items.get(relatedId);
    if (peer && !peer.relatedIds.includes(row.id)) {
      peer.relatedIds = [...peer.relatedIds, row.id].sort();
    }
  }
  row.version = parsed.value.expectedVersion + 1;
  row.updatedAt = now;
  appendHistory(
    work.extras,
    row.id,
    { actorId: work.caller.userId, event: 'links_updated', version: row.version, reason: null, commentId: null },
    now,
  );
  ctx.store.audit(work.caller.orgId, 'work.item_links_changed', 'work_item', row.id);
  return jsonResponse(toDetail(work, row), 200, ctx.requestId);
}
