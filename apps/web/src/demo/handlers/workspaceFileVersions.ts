// The demo door of the version history of a Drive file (/v1/workspace/assets/{assetId}/versions).

import type { FileVersion, FileVersionResult } from '../../api/clients/fileVersionTypes';
import { randomUuid } from '../../lib/randomUuid';
import { createBlobFieldErrors, createBlobShapeErrors, newBlobFields } from '../blobFields';
import { keptUntilMs, NEW_VERSION_FACTS, PIN_LIMIT, type FileVersionRecord } from '../fileVersionsStore';
import {
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  parseRawQuery,
  parseUuid,
} from '../http';
import { assetAccess, toAssetResponse, viewedAsset } from '../workspaceAccess';
import { readWorkspaceBody } from '../workspaceBody';
import { decodeWorkspaceCursor, encodeWorkspaceCursor, listScope, parseWorkspaceLimit } from '../workspaceLists';
import type { AssetRecord } from '../workspaceStore';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { demoBlobInUse } from './blobInUse';
import { MAX_SIZE_BYTES, storePendingBlob, toBlobResource } from './blobs';
import {
  invalid,
  issueFileDownload,
  parseDownloadDisposition,
  parseDownloadVariant,
  resolveVersionBlob,
  storageLimit,
} from './workspaceFiles';

const UPLOAD_KEYS = new Set(['filename', 'contentType', 'sizeBytes', 'sha256']);
const CREATE_KEYS = new Set(['blobId']);
const RESTORE_KEYS = new Set(['expectedCurrentVersionId']);
const PIN_KEYS = new Set(['isPinned']);

type Checked<T> = { ok: true; value: T } | { ok: false; response: Response };

interface Session {
  caller: CallerContext;
  assetId: string;
  versionId: string;
}

/** The session, then every path id: the refusals that come before the body or query is read. */
function openSession(ctx: RequestContext, params: ('assetId' | 'versionId')[]): Checked<Session> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth;
  const ids = params.map((name) => parseUuid(ctx.params[name] ?? ''));
  const bad = params.filter((_, index) => ids[index] === null);
  if (bad.length > 0) {
    return { ok: false, response: invalid(ctx.requestId, bad.map((name) => fieldError(`/${name}`, 'invalid', 'Use a valid UUID.'))) };
  }
  const [assetId, versionId = ''] = ids as string[];
  return { ok: true, value: { caller: auth.caller, assetId, versionId } };
}

async function readBody(ctx: RequestContext, errorsOf: (obj: Record<string, unknown>) => FieldError[]): Promise<Checked<Record<string, unknown>>> {
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read;
  const errors = errorsOf(read.obj);
  if (errors.length > 0) return { ok: false, response: invalid(ctx.requestId, errors) };
  return { ok: true, value: read.obj };
}

function uuidField(obj: Record<string, unknown>, allowed: Set<string>, name: string): FieldError[] {
  const errors = collectUnknownFields(obj, allowed);
  const value = obj[name];
  if (typeof value !== 'string' || parseUuid(value) === null) errors.push(fieldError(`/${name}`, 'invalid', 'Use a valid UUID.'));
  return errors;
}

/** 404 unseen, 403 for a viewer, 409 not a file, 409 in Trash. A file that passes drops its expired versions. */
function openFile(ctx: RequestContext, session: Session): Checked<AssetRecord> {
  const refuse = (response: Response) => ({ ok: false as const, response });
  const asset = viewedAsset(ctx.store, session.caller, session.assetId);
  if (!asset) return refuse(errorResponse('not_found', ctx.requestId));
  // Not the role: the owner of a file in a view-only Space may not edit it, and `canRename` says so.
  if (!assetAccess(ctx.store, asset, session.caller).canRename) return refuse(errorResponse('permission_denied', ctx.requestId));
  if (asset.kind !== 'file' || !ctx.store.workspaceFiles.versionsByAsset.has(asset.id)) {
    return refuse(errorResponse('conflict', ctx.requestId));
  }
  if (asset.trashedAt !== null) return refuse(errorResponse('asset_trashed', ctx.requestId));
  applyRetention(ctx, asset);
  return { ok: true, value: asset };
}

/** Deletes what the retention rule no longer keeps, with the blobs nothing else holds. */
function applyRetention(ctx: RequestContext, asset: AssetRecord): void {
  const files = ctx.store.workspaceFiles;
  const removed = files.history.prune(asset.id, ctx.store.nowMs());
  if (removed.length === 0) return;
  const blobIds = new Set(removed.flatMap((version) => [version.blobId, version.thumbnailBlobId]));
  let freedBytes = 0;
  for (const blobId of blobIds) {
    if (blobId === null || demoBlobInUse(ctx, asset.orgId, blobId)) continue;
    freedBytes += ctx.store.chat.blobs.get(blobId)?.sizeBytes ?? 0;
    ctx.store.chat.blobs.delete(blobId);
    files.multipart.uploads.delete(blobId);
    files.recordReclaim(asset.orgId, blobId);
  }
  const versionNumbers = removed.map((version) => version.versionNumber).sort((a, b) => a - b);
  ctx.store.audit(asset.orgId, 'workspace.file_versions_thinned', 'asset', asset.id, {
    versionNumbers,
    count: versionNumbers.length,
    freedBytes,
  });
}

function toFileVersion(ctx: RequestContext, version: FileVersionRecord): FileVersion {
  const blob = ctx.store.chat.blobs.get(version.blobId);
  const author = ctx.store.users.get(version.createdBy);
  const isCurrent = ctx.store.workspaceFiles.versionsByAsset.get(version.assetId) === version;
  const keptUntil = isCurrent ? null : keptUntilMs(version);
  return {
    id: version.id,
    versionNumber: version.versionNumber,
    filename: version.filename,
    contentType: blob?.contentType ?? '',
    sizeBytes: blob?.sizeBytes ?? 0,
    hasThumbnail: version.thumbnailBlobId !== null,
    isPinned: version.isPinned,
    isCurrent,
    restoredFromVersion: version.restoredFromVersion,
    createdBy: author ? { id: author.id, displayName: author.displayName } : null,
    createdAt: version.createdAt,
    supersededAt: version.supersededAt,
    keptUntil: keptUntil === null ? null : new Date(keptUntil).toISOString(),
  };
}

function result(ctx: RequestContext, asset: AssetRecord, caller: CallerContext, version: FileVersionRecord, status: 200 | 201): Response {
  const body: FileVersionResult = {
    asset: toAssetResponse(ctx.store, asset, caller, { detail: true }),
    version: toFileVersion(ctx, version),
  };
  return jsonResponse(body, status, ctx.requestId);
}

type NewContent = Pick<FileVersionRecord, 'blobId' | 'thumbnailBlobId' | 'filename' | 'restoredFromVersion' | 'uploadedBlobId'>;

/** What every audit row about one version carries. */
function auditFacts(ctx: RequestContext, version: FileVersionRecord) {
  return {
    versionNumber: version.versionNumber,
    blobId: version.blobId,
    sizeBytes: ctx.store.chat.blobs.get(version.blobId)?.sizeBytes ?? 0,
  };
}

/** Writes the file's next version and makes it current. */
function addVersion(ctx: RequestContext, caller: CallerContext, asset: AssetRecord, content: NewContent): Response {
  const files = ctx.store.workspaceFiles;
  const now = ctx.store.nowIso();
  const version: FileVersionRecord = {
    ...NEW_VERSION_FACTS,
    ...content,
    id: randomUuid(),
    orgId: asset.orgId,
    assetId: asset.id,
    versionNumber: files.versionsByAsset.get(asset.id)!.versionNumber + 1,
    createdBy: caller.userId,
    createdAt: now,
  };
  files.history.push(version);
  // Two changes can share a millisecond here; a new version must still move the file forward.
  asset.updatedAt = new Date(Math.max(Date.parse(now), Date.parse(asset.updatedAt) + 1)).toISOString();
  const restored = version.restoredFromVersion !== null;
  ctx.store.audit(caller.orgId, `workspace.file_version_${restored ? 'restored' : 'created'}`, 'asset', asset.id, {
    ...auditFacts(ctx, version),
    ...(restored ? { restoredFromVersion: version.restoredFromVersion } : {}),
  });
  applyRetention(ctx, asset);
  return result(ctx, asset, caller, version, 201);
}

async function handleStartVersionUpload(ctx: RequestContext): Promise<Response> {
  const session = openSession(ctx, ['assetId']);
  if (!session.ok) return session.response;
  const body = await readBody(ctx, (obj) => {
    const shape = createBlobShapeErrors(obj, UPLOAD_KEYS);
    return shape.length > 0 ? shape : createBlobFieldErrors(obj);
  });
  if (!body.ok) return body.response;
  const file = openFile(ctx, session.value);
  if (!file.ok) return file.response;

  const { caller } = session.value;
  const fields = newBlobFields(body.value);
  if (fields.sizeBytes > MAX_SIZE_BYTES) {
    return errorResponse('payload_too_large', ctx.requestId, { message: 'The file exceeds the maximum allowed size in bytes.' });
  }
  if (!ctx.store.workspaceFiles.fitsAfterPrune(ctx.store, caller.orgId, fields.sizeBytes)) {
    return storageLimit(ctx.requestId);
  }
  const { blob, upload } = storePendingBlob(ctx, caller, fields);
  ctx.store.workspaceFiles.reservations.set(blob.id, {
    orgId: caller.orgId,
    blobId: blob.id,
    sizeBytes: fields.sizeBytes,
    expiresAtMs: blob.expiresAtMs,
  });
  return jsonResponse({ blob: toBlobResource(blob), upload }, 201, ctx.requestId, { 'Cache-Control': 'no-store' });
}

async function handleCreateVersion(ctx: RequestContext): Promise<Response> {
  const session = openSession(ctx, ['assetId']);
  if (!session.ok) return session.response;
  const body = await readBody(ctx, (obj) => uuidField(obj, CREATE_KEYS, 'blobId'));
  if (!body.ok) return body.response;
  const file = openFile(ctx, session.value);
  if (!file.ok) return file.response;

  const { caller } = session.value;
  const asset = file.value;
  const files = ctx.store.workspaceFiles;
  const blobId = body.value.blobId as string;

  // Asked before the blob is judged: a repeat finds its version even once the upload was reclaimed.
  const made = files.history.of(asset.id).find((version) => version.uploadedBlobId === blobId && version.createdBy === caller.userId);
  if (made) return result(ctx, asset, caller, made, 200);

  const blob = ctx.store.chat.blobs.get(blobId);
  if (!blob || blob.orgId !== caller.orgId || blob.ownerUserId !== caller.userId) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (blob.status !== 'ready' || files.versionForBlob(caller.orgId, blobId) || demoBlobInUse(ctx, caller.orgId, blobId)) {
    return errorResponse('conflict', ctx.requestId);
  }

  const shared = files.history.of(asset.id).find((version) => {
    const older = ctx.store.chat.blobs.get(version.blobId);
    return older?.sha256 === blob.sha256 && older.sizeBytes === blob.sizeBytes && older.contentType === blob.contentType;
  });
  const reserved = files.reservations.get(blobId)?.orgId === caller.orgId;
  if (!shared && !reserved && !files.fitsAfterPrune(ctx.store, caller.orgId, blob.sizeBytes)) {
    return storageLimit(ctx.requestId);
  }
  files.reservations.delete(blobId);
  if (shared) files.recordReclaim(caller.orgId, blobId);

  return addVersion(ctx, caller, asset, {
    blobId: shared ? shared.blobId : blobId,
    thumbnailBlobId: null,
    filename: blob.filename,
    restoredFromVersion: null,
    uploadedBlobId: blobId,
  });
}

function pinnedCount(ctx: RequestContext, assetId: string): number {
  return ctx.store.workspaceFiles.history.of(assetId).filter((version) => version.isPinned).length;
}

function handleListVersions(ctx: RequestContext): Response {
  const session = openSession(ctx, ['assetId']);
  if (!session.ok) return session.response;
  const { assetId } = session.value;
  const query = parseRawQuery(ctx.rawQuery);
  const errors: FieldError[] = [];
  const limit = parseWorkspaceLimit(query.values.get('limit'));
  if (!limit.ok) errors.push(limit.error);
  const scope = listScope({ list: 'file-versions', assetId });
  let after = null;
  if (query.values.has('cursor')) {
    after = decodeWorkspaceCursor(query.values.get('cursor') ?? '', scope);
    // The key is the version number the next page starts below.
    if (after === null || !/^[1-9]\d*$/.test(after.k[0] ?? '')) errors.push(fieldError('/cursor', 'invalid', 'Cursor is invalid.'));
  }
  if (errors.length > 0 || !limit.ok) return invalid(ctx.requestId, errors);
  const file = openFile(ctx, session.value);
  if (!file.ok) return file.response;

  const before = after === null ? Number.POSITIVE_INFINITY : Number(after.k[0]);
  const rows = ctx.store.workspaceFiles.history.of(assetId).filter((version) => version.versionNumber < before);
  const page = rows.slice(0, limit.limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > page.length ? encodeWorkspaceCursor(scope, { k: [String(last.versionNumber)], id: last.id }) : null;
  return jsonResponse(
    {
      data: page.map((version) => toFileVersion(ctx, version)),
      nextCursor,
      pinnedCount: pinnedCount(ctx, assetId),
      pinLimit: PIN_LIMIT,
    },
    200,
    ctx.requestId,
  );
}

async function handleRestoreVersion(ctx: RequestContext): Promise<Response> {
  const session = openSession(ctx, ['assetId', 'versionId']);
  if (!session.ok) return session.response;
  const body = await readBody(ctx, (obj) => uuidField(obj, RESTORE_KEYS, 'expectedCurrentVersionId'));
  if (!body.ok) return body.response;
  const file = openFile(ctx, session.value);
  if (!file.ok) return file.response;

  const asset = file.value;
  const old = ctx.store.workspaceFiles.history.find(asset.id, session.value.versionId);
  if (!old) return errorResponse('not_found', ctx.requestId);
  const current = ctx.store.workspaceFiles.versionsByAsset.get(asset.id)!;
  if (old === current || current.id !== body.value.expectedCurrentVersionId) {
    return errorResponse('conflict', ctx.requestId);
  }
  return addVersion(ctx, session.value.caller, asset, {
    blobId: old.blobId,
    thumbnailBlobId: old.thumbnailBlobId,
    filename: old.filename,
    restoredFromVersion: old.versionNumber,
    uploadedBlobId: null,
  });
}

async function handlePinVersion(ctx: RequestContext): Promise<Response> {
  const session = openSession(ctx, ['assetId', 'versionId']);
  if (!session.ok) return session.response;
  const body = await readBody(ctx, (obj) => {
    const errors = collectUnknownFields(obj, PIN_KEYS);
    if (typeof obj.isPinned !== 'boolean') errors.push(fieldError('/isPinned', 'invalid', 'isPinned must be true or false.'));
    return errors;
  });
  if (!body.ok) return body.response;
  const file = openFile(ctx, session.value);
  if (!file.ok) return file.response;

  const asset = file.value;
  const version = ctx.store.workspaceFiles.history.find(asset.id, session.value.versionId);
  if (!version) return errorResponse('not_found', ctx.requestId);
  const isPinned = body.value.isPinned as boolean;
  if (version.isPinned !== isPinned) {
    if (isPinned && pinnedCount(ctx, asset.id) >= PIN_LIMIT) return errorResponse('conflict', ctx.requestId);
    version.isPinned = isPinned;
    if (!isPinned) version.unpinnedAt = ctx.store.nowIso();
    ctx.store.audit(
      session.value.caller.orgId,
      isPinned ? 'workspace.file_version_pinned' : 'workspace.file_version_unpinned',
      'asset',
      asset.id,
      auditFacts(ctx, version),
    );
  }
  return jsonResponse(
    { version: toFileVersion(ctx, version), pinnedCount: pinnedCount(ctx, asset.id), pinLimit: PIN_LIMIT },
    200,
    ctx.requestId,
  );
}

function handleDownloadVersion(ctx: RequestContext): Response {
  const session = openSession(ctx, ['assetId', 'versionId']);
  if (!session.ok) return session.response;
  const query = parseRawQuery(ctx.rawQuery);
  const variant = parseDownloadVariant(query.values.get('variant'), ctx.requestId);
  if (!variant.ok) return variant.response;
  const disposition = parseDownloadDisposition(query.values.get('disposition'), ctx.requestId);
  if (!disposition.ok) return disposition.response;
  const file = openFile(ctx, session.value);
  if (!file.ok) return file.response;

  const version = ctx.store.workspaceFiles.history.find(file.value.id, session.value.versionId);
  if (!version) return errorResponse('not_found', ctx.requestId);
  const resolved = resolveVersionBlob(ctx, version, variant.raw);
  if (!resolved.ok) return resolved.response;
  return issueFileDownload(ctx, session.value.caller, resolved.blob, disposition.raw, null, resolved.filename);
}

const BASE = '/v1/workspace/assets/:assetId/versions';

export const FILE_VERSION_ROUTE_SPECS: [string, boolean, Record<string, (ctx: RequestContext) => Response | Promise<Response>>][] = [
  [BASE, true, { GET: handleListVersions, POST: handleCreateVersion }],
  [`${BASE}/uploads`, true, { POST: handleStartVersionUpload }],
  [`${BASE}/:versionId`, true, { PATCH: handlePinVersion }],
  [`${BASE}/:versionId/restore`, true, { POST: handleRestoreVersion }],
  [`${BASE}/:versionId/download`, true, { GET: handleDownloadVersion }],
];
