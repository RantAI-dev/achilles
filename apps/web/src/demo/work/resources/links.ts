import {
  fieldError,
  jsonResponse,
  noContentResponse,
  parseUuid,
} from '../../http';
import type { RequestContext } from '../../handlers/auth';
import { randomUuid } from '../../../lib/randomUuid';
import {
  conflict,
  denied,
  invalidField,
  invalidFields,
  missing,
  openWork,
  parsePathId,
  requireItemEdit,
  requireItemRead,
  type WorkScope,
} from '../items/access';
import { readJsonBody } from '../items/bodies';
import {
  appendHistory,
  lookupReceipt,
  parseExpectedVersionQuery,
  readIdempotencyKey,
  storeReceipt,
} from '../items/extras';
import { paginateOffset, parsePageQuery } from './pagination';
import { parseResourceRef } from './ref';
import { resolveSource, type ResolvedSource } from './source';
import { findVisibleMessage } from '../../chatHistoryVisibility';
import {
  compareText,
  getResourceExtras,
  sameRef,
  type ResourceLinkRow,
} from './state';
import type { Schema } from '../state';

interface AttachInput {
  expectedVersion: number;
  source: Schema['ResourceRef'];
}

interface StoredLinkOutcome {
  link: ResourceLinkRow;
  created: boolean;
  version: number;
}

const ATTACH_KEYS = new Set(['expectedVersion', 'source']);

function cloneRef(ref: Schema['ResourceRef']): Schema['ResourceRef'] {
  return {
    sourceModule: ref.sourceModule,
    resourceType: ref.resourceType,
    resourceId: ref.resourceId,
    partType: ref.partType ?? null,
    partId: ref.partId ?? null,
    revisionId: ref.revisionId ?? null,
  };
}

function cloneLink(link: ResourceLinkRow): ResourceLinkRow {
  return { ...link, source: cloneRef(link.source) };
}

function visibleLinkResponse(
  itemId: string,
  link: ResourceLinkRow,
  version: number,
  resolved: ResolvedSource,
  canDetach: boolean,
): Schema['ItemResourceLinkResponse'] {
  return {
    id: link.id,
    linkId: link.id,
    itemId,
    relation: link.relation,
    source: cloneRef(link.source),
    title: resolved.title,
    restricted: false,
    hasOpenAccess: true,
    hasDetachAccess: canDetach,
    capabilities: { hasOpenAccess: true, hasDetachAccess: canDetach },
    itemVersion: version,
    createdAt: link.createdAt,
  };
}

function restrictedOriginResponse(
  itemId: string,
  link: ResourceLinkRow,
  version: number,
): Schema['ItemResourceLinkResponse'] {
  return {
    id: null,
    linkId: null,
    itemId,
    relation: link.relation,
    source: null,
    title: null,
    restricted: true,
    hasOpenAccess: false,
    hasDetachAccess: false,
    capabilities: { hasOpenAccess: false, hasDetachAccess: false },
    itemVersion: version,
    createdAt: link.createdAt,
  };
}

function parseAttachBody(
  ctx: RequestContext,
  body: Record<string, unknown>,
): { ok: true; value: AttachInput } | { ok: false; response: Response } {
  const errors = [] as ReturnType<typeof fieldError>[];
  for (const key of Object.keys(body)) {
    if (!ATTACH_KEYS.has(key)) {
      errors.push(fieldError(`/${key}`, 'unknown_field', `Unknown field "${key}".`));
    }
  }
  const rawVersion = body.expectedVersion;
  let expectedVersion = 0;
  if (typeof rawVersion !== 'number' || !Number.isSafeInteger(rawVersion)) {
    errors.push(fieldError('/expectedVersion', 'invalid_type', 'Must be an integer.'));
  } else {
    expectedVersion = rawVersion;
  }
  const sourceRes = parseResourceRef(body.source, '/source', ctx.requestId);
  if (!sourceRes.ok) return { ok: false, response: sourceRes.response };
  if (errors.length > 0) return { ok: false, response: invalidFields(ctx.requestId, errors) };
  return { ok: true, value: { expectedVersion, source: sourceRes.value } };
}

function responseForOutcome(
  work: WorkScope,
  itemId: string,
  outcome: StoredLinkOutcome,
  resolved: ResolvedSource,
): Response {
  const canDetach = outcome.link.relation === 'reference' && work.caller.role !== 'guest';
  return jsonResponse(
    visibleLinkResponse(itemId, outcome.link, outcome.version, resolved, canDetach),
    outcome.created ? 201 : 200,
    work.ctx.requestId,
  );
}

export function handleListItemResourceLinks(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const parsed = parsePageQuery(ctx);
  if (!parsed.ok) return parsed.response;
  const itemRes = requireItemRead(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const links = [...getResourceExtras(work.state).links.values()]
    .filter((link) => link.itemId === itemId.id && link.removedAt === null)
    .sort((a, b) => {
      if (a.relation !== b.relation) return a.relation === 'origin' ? -1 : 1;
      return compareText(a.id, b.id);
    });
  const rows: Schema['ItemResourceLinkResponse'][] = [];
  for (const link of links) {
    const resolved = resolveSource(work, link.source);
    if (resolved) {
      const canDetach = link.relation === 'reference' && work.caller.role !== 'guest';
      rows.push(visibleLinkResponse(itemId.id, link, itemRes.item.version, resolved, canDetach));
    } else if (link.relation === 'origin') {
      rows.push(restrictedOriginResponse(itemId.id, link, itemRes.item.version));
    }
  }
  const page = paginateOffset(rows, parsed.query.page, ctx.requestId);
  if (!page.ok) return page.response;
  return jsonResponse({ data: page.data, nextCursor: page.nextCursor }, 200, ctx.requestId);
}

export async function handleAttachItemResourceLink(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parseAttachBody(ctx, body.body);
  if (!parsed.ok) return parsed.response;
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const input = parsed.value;
  const resolved = resolveSource(work, input.source);
  if (!resolved) return missing(ctx.requestId);
  const key = readIdempotencyKey(ctx, false);
  if (!key.ok) return key.response;
  if (input.expectedVersion <= 0) return invalidField(ctx.requestId, '/expectedVersion');

  const route = `/work-items/${itemId.id}/resource-links`;
  if (key.key !== null) {
    const existing = lookupReceipt(work.extras, work.caller.userId, 'POST', route, key.key, input);
    if (existing.kind === 'conflict') return conflict(ctx.requestId);
    if (existing.kind === 'replay') {
      const itemRes = requireItemRead(work, itemId.id);
      if (!itemRes.ok) return itemRes.response;
      const outcome = JSON.parse(existing.record.bodyJson) as StoredLinkOutcome;
      return responseForOutcome(work, itemId.id, outcome, resolved);
    }
  }
  if (work.caller.role === 'guest') return denied(ctx.requestId);
  const itemRes = requireItemEdit(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const item = itemRes.item;
  if (item.isArchived || item.version !== input.expectedVersion) return conflict(ctx.requestId);

  const extras = getResourceExtras(work.state);
  const active = [...extras.links.values()].find(
    (link) =>
      link.itemId === itemId.id &&
      link.removedAt === null &&
      sameRef(link.source, input.source),
  );
  if (active) {
    const outcome: StoredLinkOutcome = { link: cloneLink(active), created: false, version: item.version };
    if (key.key !== null) {
      storeReceipt(work.extras, work.caller.userId, 'POST', route, key.key, input, 200, outcome);
    }
    return jsonResponse(
      visibleLinkResponse(itemId.id, active, item.version, resolved, true),
      200,
      ctx.requestId,
    );
  }

  const now = ctx.store.nowIso();
  const link: ResourceLinkRow = {
    id: randomUuid(),
    itemId: itemId.id,
    relation: 'reference',
    source: cloneRef(input.source),
    createdBy: work.caller.userId,
    createdAt: now,
    removedAt: null,
  };
  extras.links.set(link.id, link);
  item.version += 1;
  item.updatedAt = now;
  appendHistory(
    work.extras,
    item.id,
    {
      actorId: work.caller.userId,
      event: 'resource_linked',
      version: item.version,
      reason: null,
      commentId: null,
    },
    now,
  );
  ctx.store.audit(work.caller.orgId, 'work.resource_linked', 'work_item', item.id, {
    linkId: link.id,
    relation: 'reference',
    sourceModule: link.source.sourceModule,
    resourceType: link.source.resourceType,
    resourceId: link.source.resourceId,
  });
  const outcome: StoredLinkOutcome = { link: cloneLink(link), created: true, version: item.version };
  if (key.key !== null) {
    storeReceipt(work.extras, work.caller.userId, 'POST', route, key.key, input, 201, outcome);
  }
  return responseForOutcome(work, itemId.id, outcome, resolved);
}

export function handleUnlinkItemResourceLink(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const linkId = parsePathId(ctx, 'linkId');
  if (!linkId.ok) return linkId.response;
  const versionRes = parseExpectedVersionQuery(ctx, true);
  if (!versionRes.ok) return versionRes.response;
  const expectedVersion = versionRes.value!;

  const itemRead = requireItemRead(work, itemId.id);
  if (!itemRead.ok) return itemRead.response;
  const extras = getResourceExtras(work.state);
  const link = extras.links.get(linkId.id);
  if (!link || link.itemId !== itemId.id || link.removedAt !== null) return missing(ctx.requestId);
  const resolved = resolveSource(work, link.source);
  if (!resolved) return missing(ctx.requestId);
  if (work.caller.role === 'guest') return denied(ctx.requestId);
  const itemRes = requireItemEdit(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const item = itemRes.item;
  if (item.isArchived || item.version !== expectedVersion) return conflict(ctx.requestId);
  if (link.relation === 'origin') return conflict(ctx.requestId);

  const now = ctx.store.nowIso();
  link.removedAt = now;
  item.version += 1;
  item.updatedAt = now;
  appendHistory(
    work.extras,
    item.id,
    {
      actorId: work.caller.userId,
      event: 'resource_unlinked',
      version: item.version,
      reason: null,
      commentId: null,
    },
    now,
  );
  ctx.store.audit(work.caller.orgId, 'work.resource_unlinked', 'work_item', item.id, {
    linkId: link.id,
  });
  return noContentResponse(ctx.requestId);
}

export function handleReverseResourceLinks(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const parsed = parsePageQuery(ctx, [
    'sourceModule',
    'resourceType',
    'resourceId',
    'partType',
    'partId',
    'includeParts',
  ]);
  if (!parsed.ok) return parsed.response;
  const filters = new Map<string, string>();
  for (const [key, value] of parsed.query.filters) filters.set(key, value);
  let includeParts = false;
  const rawIncludeParts = filters.get('includeParts');
  if (rawIncludeParts !== undefined) {
    if (rawIncludeParts === 'true') includeParts = true;
    else if (rawIncludeParts === 'false') includeParts = false;
    else return invalidField(ctx.requestId, '/includeParts');
  }
  const rawSource: Record<string, unknown> = {};
  for (const key of ['sourceModule', 'resourceType', 'resourceId', 'partType', 'partId']) {
    const value = filters.get(key);
    if (value !== undefined) rawSource[key] = value;
  }
  if (rawSource.sourceModule === undefined) return invalidField(ctx.requestId, '/sourceModule');
  if (rawSource.resourceType === undefined) return invalidField(ctx.requestId, '/resourceType');
  if (rawSource.resourceId === undefined) return invalidField(ctx.requestId, '/resourceId');
  const sourceRes = parseResourceRef(rawSource, '', ctx.requestId);
  if (!sourceRes.ok) return sourceRes.response;
  const source = sourceRes.value;
  const resolved = resolveSource(work, source);
  if (!resolved) return jsonResponse({ data: [], nextCursor: null }, 200, ctx.requestId);

  const page = parsed.query.page;
  let cursor = '00000000-0000-0000-0000-000000000000';
  if (page.cursor !== null) {
    const parsedCursor = parseUuid(page.cursor);
    if (!parsedCursor) return invalidField(ctx.requestId, '/cursor');
    cursor = parsedCursor;
  }
  const chatConv =
    source.sourceModule === 'chat' && source.resourceType !== 'message'
      ? work.ctx.store.chat.conversations.get(source.resourceId)
      : undefined;
  const chatMember = chatConv
    ? work.ctx.store.chat.findMember(chatConv, work.caller.orgId, work.caller.userId)
    : undefined;
  const extras = getResourceExtras(work.state);
  const rawRows: Schema['BacklinkRow'][] = [];
  for (const link of extras.links.values()) {
    if (link.removedAt !== null) continue;
    if (
      link.source.sourceModule !== source.sourceModule ||
      link.source.resourceType !== source.resourceType ||
      link.source.resourceId !== source.resourceId
    ) {
      continue;
    }
    if (source.partType !== null) {
      if (link.source.partType !== source.partType || link.source.partId !== source.partId) continue;
    }
    if (source.sourceModule === 'chat' && source.resourceType !== 'message' && link.source.partType !== null) {
      const partId = link.source.partId;
      if (!chatConv || !chatMember || !partId || !findVisibleMessage(work.ctx.store, chatConv, chatMember, partId)) {
        continue;
      }
    }
    const item = work.state.items.get(link.itemId);
    if (!item || !work.acl.item(item.id)) continue;
    rawRows.push({
      linkId: link.id,
      itemId: item.id,
      itemKey: item.key,
      title: item.title,
      category: item.category,
      relation: link.relation,
      partType: link.source.partType ?? null,
      partId: link.source.partId ?? null,
      hasOpenAccess: true,
      hasDetachAccess: link.relation === 'reference' && work.caller.role !== 'guest' && !item.isArchived,
      createdAt: link.createdAt,
    });
  }
  rawRows.sort((a, b) => {
    if (a.itemId !== b.itemId) return compareText(a.itemId, b.itemId);
    if (a.relation !== b.relation) return a.relation === 'origin' ? -1 : 1;
    return compareText(a.linkId, b.linkId);
  });
  if (includeParts && source.partType === null) {
    const seen = new Set<string>();
    const deduped: Schema['BacklinkRow'][] = [];
    for (const row of rawRows) {
      const key = `${row.partType ?? ''}\0${row.partId ?? ''}\0${row.itemId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(row);
    }
    deduped.sort((a, b) => compareText(a.linkId, b.linkId));
    const afterCursor = deduped.filter((row) => row.linkId > cursor);
    const data = afterCursor.slice(0, page.limit);
    const hasMore = afterCursor.length > page.limit;
    const nextCursor = hasMore && data.length > 0 ? data[data.length - 1]!.linkId : null;
    return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
  }
  const seen = new Set<string>();
  const deduped: Schema['BacklinkRow'][] = [];
  for (const row of rawRows) {
    if (seen.has(row.itemId)) continue;
    seen.add(row.itemId);
    if (row.itemId <= cursor) continue;
    deduped.push(row);
  }
  const data = deduped.slice(0, page.limit);
  const hasMore = deduped.length > page.limit;
  const nextCursor = hasMore && data.length > 0 ? data[data.length - 1]!.itemId : null;
  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}
