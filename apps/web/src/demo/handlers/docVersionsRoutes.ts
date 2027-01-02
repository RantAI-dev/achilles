// The demo door of the document state and version routes (crates/achilles-server/src/crdt).

import type { components } from '../../api/schema.gen';
import { isClosedKind } from '../../lib/closedKinds';
import { hasDocument } from '../docKinds';
import type { DocStateRecord, DocVersionRecord } from '../docVersionsStore';
import {
  charLength,
  errorResponse,
  type FieldError,
  fieldError,
  getSessionCookie,
  hasControlChars,
  jsonResponse,
  parseUuid,
  trimWhitespace,
} from '../http';
import { assetAccess, viewedAsset } from '../workspaceAccess';
import { readWorkspaceBody } from '../workspaceBody';
import { decodeWorkspaceCursor, encodeWorkspaceCursor, keysetPage, listScope, parseWorkspaceLimit } from '../workspaceLists';
import type { CallerContext, RequestContext } from './auth';
import { openRequest, queryValue } from './docCommentsRequest';
import { issueWsTicket } from './wsTicket';

type DocumentVersion = components['schemas']['DocumentVersion'];

const MAX_NAME_CHARS = 120;
const CURSOR_SCOPE = listScope({ list: 'doc-versions' });
const BODY_MESSAGE = 'The request body is not valid.';

const invalid = (ctx: RequestContext, errors: FieldError[]) =>
  errorResponse('invalid_request', ctx.requestId, { errors });
const notFound = (ctx: RequestContext) => errorResponse('not_found', ctx.requestId);

type Opened =
  | { ok: true; caller: CallerContext; assetId: string; versionId: string; kind: string; doc: DocStateRecord }
  | { ok: false; response: Response };

/**
 * Session, path ids, then the access rule in the server's order: a document the caller cannot see, a
 * trashed one and a kind without a document are all 404; then `editor` routes refuse anyone who may not edit it.
 * Editor means `canRename`, not the role: an owner in a view-only Space may not edit.
 */
function openDocument(ctx: RequestContext, editor: boolean, params: ('assetId' | 'versionId')[]): Opened {
  const open = openRequest(ctx);
  if (!open.ok) return open;
  // Unlike the comment routes, these name every bad id.
  const ids = params.map((name) => parseUuid(ctx.params[name] ?? ''));
  const bad = params.filter((_, index) => ids[index] === null);
  if (bad.length > 0) {
    return { ok: false, response: invalid(ctx, bad.map((name) => fieldError(`/${name}`, 'invalid', 'Use a valid UUID.'))) };
  }
  const [assetId, versionId = ''] = ids as string[];
  const asset = viewedAsset(ctx.store, open.caller, assetId);
  if (!asset || !hasDocument(asset.kind) || asset.trashedAt !== null) return { ok: false, response: notFound(ctx) };
  if (editor && !assetAccess(ctx.store, asset, open.caller).canRename) {
    return { ok: false, response: errorResponse('permission_denied', ctx.requestId) };
  }
  return { ok: true, caller: open.caller, assetId, versionId, kind: asset.kind, doc: ctx.store.docVersions.documentOf(assetId) };
}

/**
 * The server refuses a write that carries a session cookie and no `Origin` (web_guard.rs); the
 * transport only judges an `Origin` that is there, so the version writes add the other half.
 */
function missingOrigin(ctx: RequestContext): Response | null {
  const headers = new Headers(ctx.init.headers);
  if (headers.get('origin') !== null || !getSessionCookie(ctx.init.headers).present) return null;
  return errorResponse('permission_denied', ctx.requestId, { message: 'The request origin is not allowed.' });
}

/** The body's one field, or the 400 of a body that is not an object with at most that field. */
async function readField(ctx: RequestContext, field: string) {
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read;
  if (Object.keys(read.obj).some((key) => key !== field)) {
    return { ok: false as const, response: errorResponse('invalid_request', ctx.requestId, { message: BODY_MESSAGE }) };
  }
  return { ok: true as const, value: read.obj[field] };
}

async function readName(ctx: RequestContext): Promise<{ ok: true; name: string } | { ok: false; response: Response }> {
  const read = await readField(ctx, 'name');
  if (!read.ok) return read;
  const name = typeof read.value === 'string' ? trimWhitespace(read.value) : '';
  if (name === '' || charLength(name) > MAX_NAME_CHARS || hasControlChars(name)) {
    const message = 'Name must be between 1 and 120 characters.';
    return { ok: false, response: invalid(ctx, [fieldError('/name', 'invalid', message)]) };
  }
  return { ok: true, name };
}

function toVersion(ctx: RequestContext, doc: DocStateRecord, version: DocVersionRecord): DocumentVersion {
  const author = version.namedBy === null ? undefined : ctx.store.users.get(version.namedBy);
  return {
    id: version.id,
    kind: version.kind,
    name: version.name,
    namedBy: author ? { id: author.id, displayName: author.displayName } : null,
    createdAt: version.createdAt,
    isCurrent: ctx.store.docVersions.isCurrent(doc, version),
  };
}

const stampOf = (ctx: RequestContext) => () => ({ createdAt: ctx.store.nowIso(), seq: ctx.store.nextSeq() });

function auditNamed(ctx: RequestContext, caller: CallerContext, assetId: string, version: DocVersionRecord): void {
  const metadata = { versionId: version.id, name: version.name };
  ctx.store.audit(caller.orgId, 'workspace.asset_version_named', 'asset', assetId, metadata, caller.userId);
}

function bytesResponse(ctx: RequestContext, state: Uint8Array, headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(state), {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Request-Id': ctx.requestId,
      ...headers,
    },
  });
}

/** A single-use ticket scoped to this document's socket. */
function handleDocWsTicket(ctx: RequestContext): Response {
  const refused = missingOrigin(ctx);
  if (refused) return refused;
  const open = openDocument(ctx, false, ['assetId']);
  if (!open.ok) return open.response;
  return issueWsTicket(ctx, open.assetId);
}

/** Anyone who sees the document reads its live state. */
function handleDocumentState(ctx: RequestContext): Response {
  const open = openDocument(ctx, false, ['assetId']);
  if (!open.ok) return open.response;
  return bytesResponse(ctx, open.doc.state, { 'Achilles-Crdt-Generation': String(open.doc.generation) });
}

function handleListVersions(ctx: RequestContext): Response {
  const open = openDocument(ctx, true, ['assetId']);
  if (!open.ok) return open.response;
  const limit = parseWorkspaceLimit(queryValue(ctx, 'limit') ?? undefined);
  const raw = queryValue(ctx, 'cursor');
  const after = raw === null ? null : decodeWorkspaceCursor(raw, CURSOR_SCOPE);
  const badCursor = raw !== null && after === null;
  if (!limit.ok || badCursor) {
    const errors = limit.ok ? [] : [limit.error];
    if (badCursor) errors.push(fieldError('/cursor', 'invalid', 'Cursor is invalid.'));
    return invalid(ctx, errors);
  }
  const rows = [...open.doc.versions.values()].map((version) => ({
    k: [version.createdAt, String(version.seq).padStart(16, '0')],
    id: version.id,
    item: version,
  }));
  const page = keysetPage(rows, true, after, limit.limit);
  const nextCursor = page.hasMore && page.last ? encodeWorkspaceCursor(CURSOR_SCOPE, page.last) : null;
  const data = page.data.map((version) => toVersion(ctx, open.doc, version));
  return jsonResponse({ data, nextCursor, generation: open.doc.generation }, 200, ctx.requestId);
}

async function handleNameLive(ctx: RequestContext): Promise<Response> {
  const refused = missingOrigin(ctx);
  if (refused) return refused;
  const open = openDocument(ctx, true, ['assetId']);
  if (!open.ok) return open.response;
  const read = await readName(ctx);
  if (!read.ok) return read.response;
  const version = ctx.store.docVersions.nameLive(open.assetId, read.name, open.caller.userId, stampOf(ctx));
  auditNamed(ctx, open.caller, open.assetId, version);
  return jsonResponse(toVersion(ctx, open.doc, version), 201, ctx.requestId);
}

async function handleRenameVersion(ctx: RequestContext): Promise<Response> {
  const refused = missingOrigin(ctx);
  if (refused) return refused;
  const open = openDocument(ctx, true, ['assetId', 'versionId']);
  if (!open.ok) return open.response;
  const read = await readName(ctx);
  if (!read.ok) return read.response;
  const version = open.doc.versions.get(open.versionId);
  if (!version) return notFound(ctx);
  Object.assign(version, { kind: 'named', name: read.name, namedBy: open.caller.userId });
  auditNamed(ctx, open.caller, open.assetId, version);
  return jsonResponse(toVersion(ctx, open.doc, version), 200, ctx.requestId);
}

/** The content of one kept version. It has no generation header: a generation names the live state. */
function handleVersionState(ctx: RequestContext): Response {
  const open = openDocument(ctx, true, ['assetId', 'versionId']);
  if (!open.ok) return open.response;
  const version = open.doc.versions.get(open.versionId);
  return version ? bytesResponse(ctx, version.state) : notFound(ctx);
}

async function handleRestoreVersion(ctx: RequestContext): Promise<Response> {
  const refused = missingOrigin(ctx);
  if (refused) return refused;
  const open = openDocument(ctx, true, ['assetId', 'versionId']);
  if (!open.ok) return open.response;
  // An editor is refused before the body is read, so the state, the generation and the
  // version list stay exactly as they were.
  if (isClosedKind(open.kind)) return errorResponse('conflict', ctx.requestId);
  const read = await readField(ctx, 'expectedGeneration');
  if (!read.ok) return read.response;
  const expected = read.value;
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 1) {
    const message = 'Expected generation must be a whole number of at least 1.';
    return invalid(ctx, [fieldError('/expectedGeneration', 'invalid', message)]);
  }
  const { doc, caller, assetId } = open;
  // The generation is judged before the version, as the server does.
  if (doc.generation !== expected) return errorResponse('conflict', ctx.requestId);
  const target = doc.versions.get(open.versionId);
  if (!target) return notFound(ctx);
  const previousVersionId = ctx.store.docVersions.restore(assetId, target, stampOf(ctx));
  const { generation } = doc;
  const metadata = { versionId: target.id, previousVersionId, generation };
  ctx.store.audit(caller.orgId, 'workspace.asset_version_restored', 'asset', assetId, metadata, caller.userId);
  return jsonResponse({ version: toVersion(ctx, doc, target), generation, previousVersionId }, 200, ctx.requestId);
}

type RouteHandler = (ctx: RequestContext) => Response | Promise<Response>;

/**
 * The rows `transport.ts` turns into routes, read with the workspace ones. `caller` is false: the
 * handlers resolve the session themselves, after the `Origin` check, in the server's order.
 */
export const DOC_VERSION_ROUTE_SPECS: [string, boolean, Record<string, RouteHandler>][] = [
  ['/v1/crdt/:assetId/ws-ticket', false, { POST: handleDocWsTicket }],
  ['/v1/crdt/:assetId/state', false, { GET: handleDocumentState }],
  ['/v1/crdt/:assetId/versions', false, { GET: handleListVersions, POST: handleNameLive }],
  ['/v1/crdt/:assetId/versions/:versionId', false, { PATCH: handleRenameVersion }],
  ['/v1/crdt/:assetId/versions/:versionId/state', false, { GET: handleVersionState }],
  ['/v1/crdt/:assetId/versions/:versionId/restore', false, { POST: handleRestoreVersion }],
];
