import {
  charLength,
  type FieldError,
  fieldError,
  hasControlChars,
  jsonResponse,
  noContentResponse,
  parseUuid,
  trimWhitespace,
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
  type WorkScope,
} from '../items/access';
import { readJsonBody } from '../items/bodies';
import { readIdempotencyKey, lookupReceipt, storeReceipt } from '../items/extras';
import { paginateOffset, parsePageQuery } from './pagination';
import { resolveAsset } from './source';
import {
  compareText,
  getResourceExtras,
  type ContextDocRow,
} from './state';
import type { Schema } from '../state';

type ContextKind = 'product' | 'project' | 'feature';

interface StoredContextOutcome {
  document: ContextDocRow;
  created: boolean;
  contextVersion: number;
}

interface DocumentView {
  id: string;
  contextKind: ContextKind;
  contextId: string;
  assetId: string;
  revisionId: string | null;
  pinned: boolean;
  source: 'direct' | 'via_feature';
  viaFeature: boolean;
  isDirect: boolean;
  featureId: string | null;
  createdAt: string;
}

const CONTEXT_KINDS = new Set(['product', 'project', 'feature']);
const NEW_DOC_KEYS = new Set(['assetId', 'revisionId', 'expectedVersion']);
const PATCH_DOC_KEYS = new Set(['pinned']);

function parseContextPath(
  ctx: RequestContext,
): { ok: true; kind: ContextKind; id: string } | { ok: false; response: Response } {
  const rawKind = ctx.params.kind ?? '';
  if (!CONTEXT_KINDS.has(rawKind)) return { ok: false, response: invalidField(ctx.requestId, '/kind') };
  const id = parseUuid(ctx.params.id ?? '');
  if (!id) return { ok: false, response: invalidField(ctx.requestId, '/contextId') };
  return { ok: true, kind: rawKind as ContextKind, id };
}

function parseNewDocument(
  ctx: RequestContext,
  body: Record<string, unknown>,
): { ok: true; assetId: string; revisionId: string | null; expectedVersion: number } | {
  ok: false;
  response: Response;
} {
  const errors: FieldError[] = [];
  for (const key of Object.keys(body)) {
    if (!NEW_DOC_KEYS.has(key)) {
      errors.push(fieldError(`/${key}`, 'unknown_field', `Unknown field "${key}".`));
    }
  }
  if (typeof body.assetId !== 'string') {
    errors.push(fieldError('/assetId', 'invalid_type', 'assetId must be a string.'));
  }
  if (typeof body.expectedVersion !== 'number' || !Number.isSafeInteger(body.expectedVersion)) {
    errors.push(fieldError('/expectedVersion', 'invalid_type', 'expectedVersion must be an integer.'));
  }
  if (body.revisionId !== undefined && body.revisionId !== null && typeof body.revisionId !== 'string') {
    errors.push(fieldError('/revisionId', 'invalid_type', 'revisionId must be a string or null.'));
  }
  if (errors.length > 0) return { ok: false, response: invalidFields(ctx.requestId, errors) };
  return {
    ok: true,
    assetId: body.assetId as string,
    revisionId: (body.revisionId as string | null | undefined) ?? null,
    expectedVersion: body.expectedVersion as number,
  };
}

function parsePatchDocument(
  ctx: RequestContext,
  body: Record<string, unknown>,
): { ok: true; pinned: boolean } | { ok: false; response: Response } {
  const errors: FieldError[] = [];
  for (const key of Object.keys(body)) {
    if (!PATCH_DOC_KEYS.has(key)) {
      errors.push(fieldError(`/${key}`, 'unknown_field', `Unknown field "${key}".`));
    }
  }
  if (typeof body.pinned !== 'boolean') {
    errors.push(fieldError('/pinned', 'invalid_type', 'pinned must be a boolean.'));
  }
  if (errors.length > 0) return { ok: false, response: invalidFields(ctx.requestId, errors) };
  return { ok: true, pinned: body.pinned as boolean };
}

function contextAccess(
  work: WorkScope,
  kind: ContextKind,
  id: string,
  write: boolean,
): { ok: true; version: number } | { ok: false; response: Response } {
  let version: number;
  let archived: boolean;
  let manager: boolean;
  if (kind === 'project') {
    const project = work.state.projects.get(id);
    if (!project || !work.acl.project(id)) return { ok: false, response: missing(work.ctx.requestId) };
    version = project.version;
    archived = project.state !== 'active';
    manager = work.acl.project(id, true);
  } else if (kind === 'product') {
    const product = work.state.products.get(id);
    if (!product || !work.acl.product(id)) return { ok: false, response: missing(work.ctx.requestId) };
    version = product.version;
    archived = product.isArchived;
    manager = work.acl.product(id, true);
  } else {
    const feature = work.state.features.get(id);
    if (!feature) return { ok: false, response: missing(work.ctx.requestId) };
    const product = work.state.products.get(feature.productId);
    if (!product || !work.acl.product(product.id)) {
      return { ok: false, response: missing(work.ctx.requestId) };
    }
    manager = feature.ownerId === work.caller.userId || work.acl.product(product.id, true);
    version = feature.version;
    archived = product.isArchived;
  }
  if (write) {
    if (work.caller.role === 'guest' || !manager) return { ok: false, response: denied(work.ctx.requestId) };
    if (archived) return { ok: false, response: conflict(work.ctx.requestId) };
  }
  return { ok: true, version };
}

function bumpContextVersion(
  work: WorkScope,
  kind: ContextKind,
  id: string,
  current: number,
  now: string,
): number {
  const next = current + 1;
  if (kind === 'project') {
    const project = work.state.projects.get(id);
    if (project) project.version = next;
  } else if (kind === 'product') {
    const product = work.state.products.get(id);
    if (product) product.version = next;
  } else {
    const feature = work.state.features.get(id);
    if (feature) {
      feature.version = next;
      feature.updatedAt = now;
    }
  }
  return next;
}

function contextDocResponse(
  view: DocumentView,
  title: string,
  contextVersion: number | null,
  canManage: boolean,
): Schema['ContextDocumentResponse'] {
  const canMutate = view.isDirect && canManage;
  return {
    id: view.id,
    contextKind: view.contextKind,
    contextId: view.contextId,
    assetId: view.assetId,
    revisionId: view.revisionId,
    pinned: view.pinned,
    source: view.source,
    viaFeature: view.viaFeature,
    isDirect: view.isDirect,
    featureId: view.featureId,
    title,
    canPin: canMutate,
    canUnlink: canMutate,
    contextVersion,
    createdAt: view.createdAt,
  };
}

function directView(row: ContextDocRow): DocumentView {
  return {
    id: row.id,
    contextKind: row.contextKind,
    contextId: row.contextId,
    assetId: row.assetId,
    revisionId: row.revisionId,
    pinned: row.pinned,
    source: 'direct',
    viaFeature: false,
    isDirect: true,
    featureId: null,
    createdAt: row.createdAt,
  };
}

export function handleListContextDocuments(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const parsedPath = parseContextPath(ctx);
  if (!parsedPath.ok) return parsedPath.response;
  const parsedQuery = parsePageQuery(ctx);
  if (!parsedQuery.ok) return parsedQuery.response;
  const { kind, id } = parsedPath;
  const access = contextAccess(work, kind, id, false);
  if (!access.ok) return access.response;

  const extras = getResourceExtras(work.state);
  const views: DocumentView[] = [];
  for (const row of extras.contextDocs.values()) {
    if (row.contextKind === kind && row.contextId === id) views.push(directView(row));
  }
  if (kind === 'product') {
    const seen = new Set<string>();
    for (const feature of work.state.features.values()) {
      if (feature.productId !== id) continue;
      for (const row of extras.contextDocs.values()) {
        if (row.contextKind !== 'feature' || row.contextId !== feature.id) continue;
        const key = `${feature.id}|${row.assetId}|${row.revisionId ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        views.push({
          id: row.id,
          contextKind: 'product',
          contextId: id,
          assetId: row.assetId,
          revisionId: row.revisionId,
          pinned: false,
          source: 'via_feature',
          viaFeature: true,
          isDirect: false,
          featureId: feature.id,
          createdAt: row.createdAt,
        });
      }
      for (const doc of feature.documents ?? []) {
        const revision = doc.revision.trim() === '' ? null : doc.revision;
        const key = `${feature.id}|${doc.sourceId}|${revision ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        views.push({
          id: doc.id,
          contextKind: 'product',
          contextId: id,
          assetId: doc.sourceId,
          revisionId: revision,
          pinned: false,
          source: 'via_feature',
          viaFeature: true,
          isDirect: false,
          featureId: feature.id,
          createdAt: doc.createdAt,
        });
      }
    }
  }
  const canManage = contextAccess(work, kind, id, true).ok;
  const rows: Schema['ContextDocumentResponse'][] = [];
  for (const view of views) {
    const resolved = resolveAsset(work, view.assetId);
    if (!resolved) continue;
    rows.push(contextDocResponse(view, resolved.title, null, canManage));
  }
  rows.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const titleOrder = compareText(a.title.toLowerCase(), b.title.toLowerCase());
    if (titleOrder !== 0) return titleOrder;
    return compareText(a.id, b.id);
  });
  const page = paginateOffset(rows, parsedQuery.query.page, ctx.requestId);
  if (!page.ok) return page.response;
  return jsonResponse({ data: page.data, nextCursor: page.nextCursor }, 200, ctx.requestId);
}

export async function handleLinkContextDocument(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parseNewDocument(ctx, body.body);
  if (!parsed.ok) return parsed.response;
  const parsedPath = parseContextPath(ctx);
  if (!parsedPath.ok) return parsedPath.response;
  const { kind, id } = parsedPath;
  const assetId = parseUuid(parsed.assetId);
  if (!assetId) return invalidField(ctx.requestId, '/assetId');
  const resolved = resolveAsset(work, assetId);
  if (!resolved) return missing(ctx.requestId);
  const key = readIdempotencyKey(ctx, false);
  if (!key.ok) return key.response;
  if (parsed.expectedVersion <= 0) return invalidField(ctx.requestId, '/expectedVersion');
  let revisionId: string | null = null;
  if (parsed.revisionId !== null) {
    const trimmed = trimWhitespace(parsed.revisionId);
    if (trimmed !== '') {
      if (charLength(trimmed) > 120 || hasControlChars(trimmed)) {
        return invalidField(ctx.requestId, '/revisionId');
      }
      revisionId = trimmed;
    }
  }
  const input = {
    assetId,
    revisionId,
    expectedVersion: parsed.expectedVersion,
  };
  const access = contextAccess(work, kind, id, true);
  if (!access.ok) return access.response;
  const currentVersion = access.version;

  const route = `/work-contexts/${kind}/${id}/documents`;
  if (key.key !== null) {
    const existing = lookupReceipt(work.extras, work.caller.userId, 'POST', route, key.key, input);
    if (existing.kind === 'conflict') return conflict(ctx.requestId);
    if (existing.kind === 'replay') {
      const outcome = JSON.parse(existing.record.bodyJson) as StoredContextOutcome;
      return jsonResponse(
        contextDocResponse(directView(outcome.document), resolved.title, outcome.contextVersion, true),
        outcome.created ? 201 : 200,
        ctx.requestId,
      );
    }
  }
  if (currentVersion !== input.expectedVersion) return conflict(ctx.requestId);
  const extras = getResourceExtras(work.state);
  const existingDoc = [...extras.contextDocs.values()].find(
    (row) =>
      row.contextKind === kind &&
      row.contextId === id &&
      row.assetId === assetId &&
      (row.revisionId ?? null) === revisionId,
  );
  if (existingDoc) {
    const outcome: StoredContextOutcome = {
      document: { ...existingDoc },
      created: false,
      contextVersion: currentVersion,
    };
    if (key.key !== null) {
      storeReceipt(work.extras, work.caller.userId, 'POST', route, key.key, input, 200, outcome);
    }
    return jsonResponse(
      contextDocResponse(directView(existingDoc), resolved.title, currentVersion, true),
      200,
      ctx.requestId,
    );
  }

  const now = ctx.store.nowIso();
  const document: ContextDocRow = {
    id: randomUuid(),
    contextKind: kind,
    contextId: id,
    assetId,
    revisionId,
    pinned: false,
    createdBy: work.caller.userId,
    createdAt: now,
    updatedAt: now,
  };
  extras.contextDocs.set(document.id, document);
  const nextVersion = bumpContextVersion(work, kind, id, currentVersion, now);
  ctx.store.audit(work.caller.orgId, 'work.context_document_linked', 'work_context_document', document.id, {
    contextKind: kind,
    contextId: id,
    assetId,
  });
  const outcome: StoredContextOutcome = {
    document: { ...document },
    created: true,
    contextVersion: nextVersion,
  };
  if (key.key !== null) {
    storeReceipt(work.extras, work.caller.userId, 'POST', route, key.key, input, 201, outcome);
  }
  return jsonResponse(
    contextDocResponse(directView(document), resolved.title, nextVersion, true),
    201,
    ctx.requestId,
  );
}

export async function handlePatchContextDocument(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parsePatchDocument(ctx, body.body);
  if (!parsed.ok) return parsed.response;
  const parsedPath = parseContextPath(ctx);
  if (!parsedPath.ok) return parsedPath.response;
  const { kind, id } = parsedPath;
  const linkId = parseUuid(ctx.params.linkId ?? '');
  if (!linkId) return invalidField(ctx.requestId, '/linkId');

  const writeAccess = contextAccess(work, kind, id, true);
  if (!writeAccess.ok) return writeAccess.response;
  const extras = getResourceExtras(work.state);
  const document = extras.contextDocs.get(linkId);
  if (!document || document.contextKind !== kind || document.contextId !== id) {
    return missing(ctx.requestId);
  }
  const resolved = resolveAsset(work, document.assetId);
  if (!resolved) return missing(ctx.requestId);
  document.pinned = parsed.pinned;
  document.updatedAt = ctx.store.nowIso();
  ctx.store.audit(
    work.caller.orgId,
    parsed.pinned ? 'work.context_document_pinned' : 'work.context_document_unpinned',
    'work_context_document',
    document.id,
    { contextKind: kind, contextId: id, pinned: parsed.pinned },
  );
  return jsonResponse(contextDocResponse(directView(document), resolved.title, null, true), 200, ctx.requestId);
}

export function handleDeleteContextDocument(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const parsedPath = parseContextPath(ctx);
  if (!parsedPath.ok) return parsedPath.response;
  const { kind, id } = parsedPath;
  const linkId = parseUuid(ctx.params.linkId ?? '');
  if (!linkId) return invalidField(ctx.requestId, '/linkId');
  const writeAccess = contextAccess(work, kind, id, true);
  if (!writeAccess.ok) return writeAccess.response;
  const extras = getResourceExtras(work.state);
  const document = extras.contextDocs.get(linkId);
  if (!document || document.contextKind !== kind || document.contextId !== id) {
    return missing(ctx.requestId);
  }
  const resolved = resolveAsset(work, document.assetId);
  if (!resolved) {
    const asset = ctx.store.workspace.assets.get(document.assetId);
    if (!asset || asset.orgId !== work.caller.orgId || asset.trashedAt === null) {
      return missing(ctx.requestId);
    }
  }
  const now = ctx.store.nowIso();
  extras.contextDocs.delete(document.id);
  bumpContextVersion(work, kind, id, writeAccess.version, now);
  ctx.store.audit(work.caller.orgId, 'work.context_document_unlinked', 'work_context_document', document.id, {
    contextKind: kind,
    contextId: id,
    assetId: document.assetId,
  });
  return noContentResponse(ctx.requestId);
}
