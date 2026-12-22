import type { BlobRecord } from '../chatStore';
import {
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  generateToken,
  jsonResponse,
  parseRawQuery,
  parseUuid,
} from '../http';
import { detectMediaType, isGifBytes } from '../../lib/mediaSniff';
import { randomUuid } from '../../lib/randomUuid';
import { assetAccess, toAssetResponse, viewedAsset } from '../workspaceAccess';
import { readWorkspaceBody } from '../workspaceBody';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import {
  computeSha256Hex,
  contentDisposition,
  createBlobFieldErrors,
  createBlobShapeErrors,
  MAX_SIZE_BYTES,
  newBlobFields,
  storePendingBlob,
  toBlobResource,
} from './blobs';
import { newAsset, validTitle } from './workspaceAssets';
import { viewedSpace } from './workspaceSpaces';
import {
  creatorStanding,
  hashShareLinkToken,
  isShareLinkExpired,
  recordShareLinkUse,
  shareLinkByTokenHash,
  standingQualifies,
} from '../workspaceShareLinkAccess';
import { stringField, stringTypeErrors } from './workspaceShareLinks';
import { withinThumbnailCap } from './workspaceImageDims';

const WORKSPACE_CREATE_KEYS = new Set(['filename', 'contentType', 'sizeBytes', 'sha256', 'spaceId', 'assetId']);
const ATTACH_KEYS = new Set(['blobId', 'spaceId', 'title']);
const THUMBNAIL_MAX_BYTES = 262_144;
const DOWNLOAD_TTL_MS = 300 * 1000;
const UPLOAD_TTL_MS = 900 * 1000;

function invalid(requestId: string, errors: FieldError[]): Response {
  return errorResponse('invalid_request', requestId, { errors });
}

function storageLimit(requestId: string): Response {
  return errorResponse('workspace_storage_limit_reached', requestId);
}

function asciiAt(bytes: Uint8Array, at: number, length: number): string {
  return bytes.length >= at + length ? String.fromCharCode(...bytes.subarray(at, at + length)) : '';
}

/** crates/achilles-blobs/src/sniff.rs is_mpeg_audio: an ID3 tag or a valid MPEG frame sync. */
function isMpegAudio(bytes: Uint8Array): boolean {
  if (asciiAt(bytes, 0, 3) === 'ID3') return true;
  if (bytes.length < 3) return false;
  const layer = (bytes[1] >> 1) & 0x03;
  return (
    bytes[0] === 0xff &&
    bytes[1] !== 0xd8 &&
    (bytes[1] & 0xe0) === 0xe0 &&
    ((bytes[1] >> 3) & 0x03) !== 0b01 &&
    (layer === 0b01 || layer === 0b10) &&
    (bytes[2] >> 4) !== 0x0f &&
    ((bytes[2] >> 2) & 0x03) !== 0b11
  );
}

/**
 * The type sniffed from a blob's bytes: `detectMediaType` plus the `detect_file` extras it
 * misses (GIF, PDF, and the audio types), in the server's order.
 */
export function detectedTypeOf(blob: BlobRecord): string | null {
  if (blob.detectedType) return blob.detectedType;
  const bytes = blob.finalBytes ?? blob.stagedBytes;
  if (!bytes) return null;
  const sniffed = detectMediaType(bytes);
  if (sniffed) return sniffed;
  // sniff.rs detect_file: an ftyp box the five-type sniff rejects never falls through,
  // except the audio brand `M4A `.
  if (asciiAt(bytes, 4, 4) === 'ftyp') {
    return asciiAt(bytes, 8, 4) === 'M4A ' ? 'audio/mp4' : null;
  }
  // crates/achilles-blobs/src/sniff.rs:73-75 detect_file names a PDF the five-type sniff misses.
  const pdf =
    bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
  if (pdf) return 'application/pdf';
  if (isGifBytes(bytes)) return 'image/gif';
  // sniff.rs detect_file audio: OggS, RIFF/WAVE, then MPEG audio.
  if (asciiAt(bytes, 0, 4) === 'OggS') return 'audio/ogg';
  if (asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 4) === 'WAVE') return 'audio/wav';
  if (isMpegAudio(bytes)) return 'audio/mpeg';
  return null;
}

function parseTargetId(
  raw: unknown,
  field: string,
  requestId: string
): { ok: true; id: string | null } | { ok: false; response: Response } {
  if (raw === undefined || raw === null) return { ok: true, id: null };
  if (typeof raw !== 'string' || parseUuid(raw) === null) {
    return {
      ok: false,
      response: invalid(requestId, [fieldError(field, 'invalid', 'Use a valid UUID.')]),
    };
  }
  return { ok: true, id: raw };
}

// crates/achilles-server/src/workspace/files.rs create_workspace_upload, and
// crates/achilles-workspace/src/files/upload_target.rs:21-69 check_upload_target.
export async function handleCreateWorkspaceUpload(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const caller = auth.caller;
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;

  const shapeErrors = createBlobShapeErrors(obj, WORKSPACE_CREATE_KEYS);
  if (shapeErrors.length > 0) return invalid(ctx.requestId, shapeErrors);

  const hasSpace = obj.spaceId !== undefined && obj.spaceId !== null;
  const hasAsset = obj.assetId !== undefined && obj.assetId !== null;
  if (hasSpace && hasAsset) {
    return invalid(ctx.requestId, [
      fieldError('/assetId', 'invalid', 'spaceId and assetId cannot be used together.'),
    ]);
  }
  const spaceParsed = parseTargetId(obj.spaceId, '/spaceId', ctx.requestId);
  if (!spaceParsed.ok) return spaceParsed.response;
  const assetParsed = parseTargetId(obj.assetId, '/assetId', ctx.requestId);
  if (!assetParsed.ok) return assetParsed.response;

  if (assetParsed.id !== null) {
    const asset = viewedAsset(ctx.store, caller, assetParsed.id);
    if (!asset) return errorResponse('not_found', ctx.requestId);
    const role = assetAccess(ctx.store, asset, caller).role;
    if (role !== 'owner' && role !== 'editor') return errorResponse('permission_denied', ctx.requestId);
    if (asset.kind !== 'doc' && asset.kind !== 'slide') return errorResponse('conflict', ctx.requestId);
    if (asset.trashedAt !== null) return errorResponse('asset_trashed', ctx.requestId);
  } else if (spaceParsed.id !== null) {
    const seen = viewedSpace(ctx, caller, spaceParsed.id);
    if (!seen) return errorResponse('not_found', ctx.requestId);
    if (!seen.rel.editor) return errorResponse('permission_denied', ctx.requestId);
  } else if (caller.role === 'guest') {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const fieldErrors = createBlobFieldErrors(obj);
  if (fieldErrors.length > 0) return invalid(ctx.requestId, fieldErrors);
  const fields = newBlobFields(obj);
  if (fields.sizeBytes > MAX_SIZE_BYTES) {
    return errorResponse('payload_too_large', ctx.requestId, {
      message: 'The file exceeds the maximum allowed size in bytes.',
    });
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
  return jsonResponse(
    { blob: toBlobResource(blob), upload },
    201,
    ctx.requestId,
    { 'Cache-Control': 'no-store' }
  );
}

// crates/achilles-workspace/src/files/attach.rs attach_file (guest, then title, then the Space
// create, then the blob under the org lock: another person's blob reads as unknown, an attached
// or pending blob conflicts, and an unreserved blob counts against the quota only now).
export async function handleAttachWorkspaceFile(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const caller: CallerContext = auth.caller;
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;

  const errors = collectUnknownFields(obj, ATTACH_KEYS);
  if (typeof obj.blobId !== 'string' || parseUuid(obj.blobId) === null) {
    errors.push(fieldError('/blobId', 'invalid', 'Use a valid UUID.'));
  }
  const spaceParsed = parseTargetId(obj.spaceId, '/spaceId', ctx.requestId);
  if (!spaceParsed.ok) return spaceParsed.response;
  if (obj.title !== undefined && obj.title !== null && typeof obj.title !== 'string') {
    errors.push(fieldError('/title', 'invalid_type', 'title must be a string.'));
  }
  if (errors.length > 0) return invalid(ctx.requestId, errors);
  const blobId = obj.blobId as string;
  const spaceId = spaceParsed.id;

  if (spaceId === null && caller.role === 'guest') {
    return errorResponse('permission_denied', ctx.requestId);
  }

  let title: string;
  if (typeof obj.title === 'string') {
    const valid = validTitle(obj.title);
    if (valid === null) {
      return invalid(ctx.requestId, [
        fieldError('/title', 'invalid', 'Use 1 to 255 characters, with no control characters.'),
      ]);
    }
    title = valid;
  } else {
    const peeked = ctx.store.chat.blobs.get(blobId);
    const fromBlob =
      peeked && peeked.orgId === caller.orgId && peeked.ownerUserId === caller.userId
        ? validTitle(peeked.filename)
        : null;
    title = fromBlob ?? 'Untitled file';
  }

  if (spaceId !== null) {
    const seen = viewedSpace(ctx, caller, spaceId);
    if (!seen) return errorResponse('not_found', ctx.requestId);
    if (!seen.rel.editor) return errorResponse('permission_denied', ctx.requestId);
  }

  const blob = ctx.store.chat.blobs.get(blobId);
  if (!blob || blob.orgId !== caller.orgId || blob.ownerUserId !== caller.userId) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (ctx.store.workspaceFiles.versionForBlob(caller.orgId, blobId)) {
    return errorResponse('conflict', ctx.requestId);
  }
  if (blob.status !== 'ready') {
    return errorResponse('conflict', ctx.requestId);
  }

  const reservation = ctx.store.workspaceFiles.reservations.get(blobId);
  if (reservation && reservation.orgId === caller.orgId) {
    ctx.store.workspaceFiles.reservations.delete(blobId);
  } else if (!ctx.store.workspaceFiles.fitsAfterPrune(ctx.store, caller.orgId, blob.sizeBytes)) {
    return storageLimit(ctx.requestId);
  }

  const asset = newAsset(ctx, caller, 'file', title, spaceId);
  ctx.store.workspace.assets.set(asset.id, asset);
  const now = ctx.store.nowIso();
  ctx.store.workspaceFiles.versionsByAsset.set(asset.id, {
    id: randomUuid(),
    orgId: caller.orgId,
    assetId: asset.id,
    versionNumber: 1,
    blobId,
    thumbnailBlobId: null,
    createdBy: caller.userId,
    createdAt: now,
  });
  ctx.store.audit(caller.orgId, 'workspace.asset_created', 'asset', asset.id);
  ctx.store.audit(caller.orgId, 'workspace.file_version_created', 'asset', asset.id, {
    versionNumber: 1,
    blobId,
    sizeBytes: blob.sizeBytes,
  });
  return jsonResponse(toAssetResponse(ctx.store, asset, caller, { detail: true }), 201, ctx.requestId);
}

async function readBodyBytes(init: RequestInit): Promise<Uint8Array> {
  if (init.body === undefined || init.body === null) return new Uint8Array(0);
  return new Uint8Array(await new Response(init.body).arrayBuffer());
}

// crates/achilles-server/src/workspace/files.rs set_asset_thumbnail (permission before the body
// is read, the byte cap while reading, then type and dimensions on /body), and
// crates/achilles-workspace/src/files/thumbnail.rs:30-80 prepare_thumbnail.
export async function handleSetAssetThumbnail(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const caller = auth.caller;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) {
    return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  }
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  const role = assetAccess(ctx.store, asset, caller).role;
  if (role !== 'owner' && role !== 'editor') return errorResponse('permission_denied', ctx.requestId);
  if (asset.trashedAt !== null) return errorResponse('asset_trashed', ctx.requestId);
  if (asset.kind !== 'file') return errorResponse('conflict', ctx.requestId);
  const version = ctx.store.workspaceFiles.versionsByAsset.get(asset.id);
  if (!version) return errorResponse('conflict', ctx.requestId);
  const fileBlob = ctx.store.chat.blobs.get(version.blobId);
  const detected = fileBlob ? detectedTypeOf(fileBlob) : null;
  if (!detected || !detected.startsWith('image/')) return errorResponse('conflict', ctx.requestId);

  const bytes = await readBodyBytes(ctx.init);
  if (bytes.byteLength > THUMBNAIL_MAX_BYTES) {
    return errorResponse('payload_too_large', ctx.requestId);
  }
  const declared = (new Headers(ctx.init.headers).get('content-type') ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const sniffed = detectMediaType(bytes);
  const typeMatches =
    (sniffed === 'image/webp' || sniffed === 'image/jpeg') && sniffed === declared;
  if (!typeMatches || !withinThumbnailCap(bytes)) {
    return invalid(ctx.requestId, [
      fieldError('/body', 'invalid', 'Thumbnail must be a WebP or JPEG image no larger than 400 by 400 pixels.'),
    ]);
  }
  if (!ctx.store.workspaceFiles.fitsAfterPrune(ctx.store, caller.orgId, bytes.byteLength)) {
    return storageLimit(ctx.requestId);
  }

  const nowMs = Date.now();
  const thumbnailId = randomUuid();
  const thumbnail: BlobRecord = {
    id: thumbnailId,
    orgId: caller.orgId,
    ownerUserId: caller.userId,
    filename: declared === 'image/webp' ? 'thumbnail.webp' : 'thumbnail.jpg',
    contentType: declared,
    sizeBytes: bytes.byteLength,
    sha256: await computeSha256Hex(bytes),
    status: 'ready',
    createdAt: new Date(nowMs).toISOString(),
    uploadedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + UPLOAD_TTL_MS).toISOString(),
    expiresAtMs: nowMs + UPLOAD_TTL_MS,
    stagedBytes: null,
    finalBytes: bytes,
    detectedType: declared,
    sourceUrl: null,
  };
  ctx.store.chat.blobs.set(thumbnailId, thumbnail);
  const replacedThumbnailId = version.thumbnailBlobId;
  version.thumbnailBlobId = thumbnailId;
  if (replacedThumbnailId !== null) {
    // The server drops the replaced thumbnail's refs row and schedules its reclaim only when no
    // version still references the blob (a duplicate copies the version onto the same blob).
    const stillReferenced = [...ctx.store.workspaceFiles.versionsByAsset.values()].some(
      (other) => other.blobId === replacedThumbnailId || other.thumbnailBlobId === replacedThumbnailId
    );
    if (!stillReferenced) {
      ctx.store.chat.blobs.delete(replacedThumbnailId);
      ctx.store.workspaceFiles.recordReclaim(caller.orgId, replacedThumbnailId);
    }
  }
  ctx.store.audit(caller.orgId, 'workspace.thumbnail_set', 'asset', asset.id);
  return jsonResponse(toAssetResponse(ctx.store, asset, caller, { detail: true }), 200, ctx.requestId);
}

// crates/achilles-blobs/src/mime_policy.rs:34-47 PREVIEW_ALLOWLIST (the twelve types a download
// may claim: the storage list minus text/plain).
const PREVIEW_ALLOWLIST = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf', 'video/mp4', 'video/webm',
  'audio/mp4', 'audio/webm', 'audio/mpeg', 'audio/ogg', 'audio/wav',
]);
// crates/achilles-blobs/src/mime_policy.rs:50-62 INLINE_SAFE_ALLOWLIST (the eleven types allowed
// to render inline: the preview list minus application/pdf).
const INLINE_SAFE_ALLOWLIST = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/webm',
  'audio/mp4', 'audio/webm', 'audio/mpeg', 'audio/ogg', 'audio/wav',
]);
const OCTET_STREAM = 'application/octet-stream';

/**
 * crates/achilles-blobs/src/mime_policy.rs:80-96 response_content_type with use_detected true, as
 * crates/achilles-server/src/workspace/downloads.rs:125 signs Drive downloads: a sniffed preview
 * type signs, everything else is application/octet-stream.
 */
function responseContentType(detected: string | null): string {
  return detected !== null && PREVIEW_ALLOWLIST.has(detected) ? detected : OCTET_STREAM;
}

/** crates/achilles-blobs/src/mime_policy.rs:100-110 clamp_disposition. */
function clampDisposition(
  requested: 'inline' | 'attachment',
  detected: string | null
): 'inline' | 'attachment' {
  return requested === 'inline' && detected !== null && INLINE_SAFE_ALLOWLIST.has(detected)
    ? 'inline'
    : 'attachment';
}

type ParsedDownloadField =
  | { ok: true; raw: string | undefined }
  | { ok: false; response: Response };

/** downloads.rs parse_variant: `file` by default, or `thumbnail`. */
function parseDownloadVariant(raw: string | undefined, requestId: string): ParsedDownloadField {
  if (raw !== undefined && raw !== 'file' && raw !== 'thumbnail') {
    return {
      ok: false,
      response: invalid(requestId, [fieldError('/variant', 'invalid', 'Variant must be file or thumbnail.')]),
    };
  }
  return { ok: true, raw };
}

/** downloads.rs parse_disposition: `attachment` by default, or `inline` (clamped when signed). */
function parseDownloadDisposition(raw: string | undefined, requestId: string): ParsedDownloadField {
  if (raw !== undefined && raw !== 'attachment' && raw !== 'inline') {
    return {
      ok: false,
      response: invalid(requestId, [
        fieldError('/disposition', 'invalid', 'Disposition must be attachment or inline.'),
      ]),
    };
  }
  return { ok: true, raw };
}

type ResolvedFileBlob = { ok: true; blob: BlobRecord } | { ok: false; response: Response };

/**
 * files/download.rs resolve_blob beside the caller's own trashed check: not a live file with
 * content is 409 conflict, a thumbnail variant without one is 404 not_found. Shared by the
 * viewer and the share-link downloads, so neither copies the other's rules.
 */
function resolveFileBlob(ctx: RequestContext, assetId: string, variantRaw: string | undefined): ResolvedFileBlob {
  const asset = ctx.store.workspace.assets.get(assetId);
  if (!asset || asset.kind !== 'file') return { ok: false, response: errorResponse('conflict', ctx.requestId) };
  const version = ctx.store.workspaceFiles.versionsByAsset.get(asset.id);
  if (!version) return { ok: false, response: errorResponse('conflict', ctx.requestId) };
  const targetBlobId = variantRaw === 'thumbnail' ? version.thumbnailBlobId : version.blobId;
  if (targetBlobId === null) return { ok: false, response: errorResponse('not_found', ctx.requestId) };
  const blob = ctx.store.chat.blobs.get(targetBlobId);
  if (!blob) return { ok: false, response: errorResponse('not_found', ctx.requestId) };
  if (blob.status !== 'ready') return { ok: false, response: errorResponse('conflict', ctx.requestId) };
  return { ok: true, blob };
}

/** downloads.rs issue_download: mint the presigned answer and audit it, with the link when one opened it. */
export function issueFileDownload(
  ctx: RequestContext,
  caller: CallerContext,
  blob: BlobRecord,
  dispositionRaw: string | undefined,
  shareLinkId: string | null,
): Response {
  const nowMs = Date.now();
  const expiresAtMs = nowMs + DOWNLOAD_TTL_MS;
  const token = generateToken();
  const detected = detectedTypeOf(blob);
  const disposition = clampDisposition(dispositionRaw === 'inline' ? 'inline' : 'attachment', detected);
  const signedType = responseContentType(detected);
  ctx.store.chat.downloadTokens.set(token, {
    token,
    blobId: blob.id,
    expiresAtMs,
    disposition,
    responseContentType: signedType,
  });
  ctx.store.audit(
    caller.orgId,
    'blob.download_issued',
    'blob',
    blob.id,
    shareLinkId === null ? undefined : { shareLinkId },
    caller.userId,
  );
  // The signed query mirrors the server's presigned response overrides; the token stays authoritative.
  const signedQuery = new URLSearchParams({
    token,
    'X-Amz-Expires': '300',
    'response-content-disposition': contentDisposition(blob.filename, disposition),
    'response-content-type': signedType,
    'response-cache-control': 'private, no-store',
  });
  return jsonResponse(
    {
      url: `https://blobs.demo.invalid/demo-downloads/${blob.id}?${signedQuery}`,
      expiresAt: new Date(expiresAtMs).toISOString(),
      filename: blob.filename,
      // The JSON answers the declared type (downloads.rs FileDownloadResponse copies
      // blob.content_type), never the sniff or the storage clamp signed into the URL.
      contentType: blob.contentType,
      sizeBytes: blob.sizeBytes,
    },
    200,
    ctx.requestId,
    { 'Cache-Control': 'no-store' }
  );
}

// crates/achilles-server/src/workspace/downloads.rs download_asset_file (variant and disposition
// parsed before the viewer check), and crates/achilles-workspace/src/files/download.rs
// resolve_viewer_download (404 unseen, 409 asset_trashed, 409 conflict not a live file with
// content, 404 a thumbnail variant without one).
export function handleDownloadAssetFile(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const caller = auth.caller;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) {
    return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  }
  const query = parseRawQuery(ctx.rawQuery);
  const variant = parseDownloadVariant(query.values.get('variant'), ctx.requestId);
  if (!variant.ok) return variant.response;
  const disposition = parseDownloadDisposition(query.values.get('disposition'), ctx.requestId);
  if (!disposition.ok) return disposition.response;

  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (asset.trashedAt !== null) return errorResponse('asset_trashed', ctx.requestId);
  const resolved = resolveFileBlob(ctx, asset.id, variant.raw);
  if (!resolved.ok) return resolved.response;
  return issueFileDownload(ctx, caller, resolved.blob, disposition.raw, null);
}

const SHARE_LINK_DOWNLOAD_KEYS = new Set(['token', 'linkId', 'variant', 'disposition']);

// crates/achilles-server/src/workspace/downloads.rs download_share_link_file (exactly one of
// token or linkId, then variant and disposition, before the link opens), and
// crates/achilles-workspace/src/files/download.rs resolve_link_download with share_links/access.rs
// admit (guest on a members link is not_found; revoked and expired answer so; a trashed or gone
// asset is not_found; a creator who no longer qualifies answers as revoked; a linkId needs an
// earlier open's use row). The use row and the download audit are written only when the blob
// resolves, as the server's rolled-back transaction leaves neither on a refusal.
export async function handleDownloadShareLinkFile(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const caller: CallerContext = auth.caller;
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;
  const shape = [
    ...collectUnknownFields(obj, SHARE_LINK_DOWNLOAD_KEYS),
    ...stringTypeErrors(obj, ['token', 'linkId', 'variant', 'disposition']),
  ];
  if (shape.length > 0) return invalid(ctx.requestId, shape);

  const token = stringField(obj, 'token');
  const rawLinkId = stringField(obj, 'linkId');
  if (token !== undefined && rawLinkId !== undefined) {
    return invalid(ctx.requestId, [
      fieldError('/linkId', 'invalid', 'Give exactly one of token or linkId, not both.'),
    ]);
  }
  if (token !== undefined && token === '') {
    return invalid(ctx.requestId, [fieldError('/token', 'invalid', 'Give the share link token.')]);
  }
  if (token === undefined && rawLinkId === undefined) {
    return invalid(ctx.requestId, [fieldError('/token', 'invalid', 'Give exactly one of token or linkId.')]);
  }
  let linkId: string | null = null;
  if (rawLinkId !== undefined) {
    linkId = parseUuid(rawLinkId);
    if (!linkId) {
      return invalid(ctx.requestId, [fieldError('/linkId', 'invalid', 'Use a valid UUID.')]);
    }
  }
  const variant = parseDownloadVariant(stringField(obj, 'variant'), ctx.requestId);
  if (!variant.ok) return variant.response;
  const disposition = parseDownloadDisposition(stringField(obj, 'disposition'), ctx.requestId);
  if (!disposition.ok) return disposition.response;

  const link =
    token !== undefined
      ? shareLinkByTokenHash(ctx.store, caller.orgId, hashShareLinkToken(token))
      : ctx.store.workspace.shareLinks.find((candidate) => candidate.orgId === caller.orgId && candidate.id === linkId);
  if (!link) return errorResponse('not_found', ctx.requestId);
  if (
    linkId !== null &&
    !ctx.store.workspace.shareLinkUses.some(
      (use) => use.orgId === caller.orgId && use.linkId === link.id && use.userId === caller.userId,
    )
  ) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (caller.role === 'guest' && link.audience === 'members') {
    return errorResponse('not_found', ctx.requestId);
  }
  if (link.revokedAt !== null) return errorResponse('share_link_revoked', ctx.requestId);
  const nowMs = Date.now();
  if (isShareLinkExpired(link, nowMs)) return errorResponse('share_link_expired', ctx.requestId);
  const asset = ctx.store.workspace.assets.get(link.assetId);
  if (!asset || asset.orgId !== caller.orgId || asset.trashedAt !== null) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (!standingQualifies(creatorStanding(ctx.store, asset, link.createdBy), link.role)) {
    return errorResponse('share_link_revoked', ctx.requestId);
  }

  const resolved = resolveFileBlob(ctx, asset.id, variant.raw);
  if (!resolved.ok) return resolved.response;
  // Only a token open records a use: the server's link_access_by_id (share_links/access.rs) does not.
  if (linkId === null) recordShareLinkUse(ctx.store, caller.orgId, link.id, caller.userId);
  return issueFileDownload(ctx, caller, resolved.blob, disposition.raw, link.id);
}
