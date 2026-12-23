import type { BlobRecord, BlobResource } from '../chatStore';
import {
  charLength,
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  generateToken,
  hasControlChars,
  jsonResponse,
  MAX_BODY_BYTES,
  noContentResponse,
  parseRawQuery,
  parseUuid,
  trimWhitespace,
} from '../http';
import { detectMediaType } from '../../lib/mediaSniff';
import { type RequestContext, resolveCaller } from './auth';
import { demoBlobInUse } from './blobInUse';
import { isPlainObject, parseChatJsonBody } from './chatShared';
import { randomUuid } from '../../lib/randomUuid';
import { requireSubtle } from '../../lib/subtleCrypto';

const MAX_FILENAME_CHARS = 255;
export const MAX_SIZE_BYTES = 26_214_400;
const UPLOAD_TTL_MS = 900 * 1000;
const DOWNLOAD_TTL_MS = 300 * 1000;
// crates/achilles-workspace/src/storage/blob_guard.rs:109-127 extend: a completed blob's
// reservation lasts at least one hour from the complete (called at
// crates/achilles-blobs/src/service.rs:490), not just the 15-minute upload TTL.
const RESERVATION_EXTEND_MS = 3600 * 1000;

// crates/achilles-blobs/src/mime_policy.rs:17-31 STORAGE_ALLOWLIST (the thirteen types stored
// under their declared name; anything else is stored as application/octet-stream).
const STORAGE_ALLOWLIST = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf', 'video/mp4', 'video/webm',
  'audio/mp4', 'audio/webm', 'audio/mpeg', 'audio/ogg', 'audio/wav', 'text/plain',
]);

/**
 * crates/achilles-blobs/src/mime_policy.rs:66-72 storage_content_type, as the upload target
 * signs it (crates/achilles-blobs/src/service.rs:368,390) and complete verifies it (:435).
 * `create_with_quota` shares `create_inner`, so this is every blob, not Workspace only.
 */
function storageContentType(declared: string): string {
  return STORAGE_ALLOWLIST.has(declared) ? declared : 'application/octet-stream';
}

const CREATE_BLOB_KEYS = new Set(['filename', 'contentType', 'sizeBytes', 'sha256']);
const MEDIA_PART_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const utf8Encoder = new TextEncoder();

export function toBlobResource(blob: BlobRecord): BlobResource {
  return {
    id: blob.id,
    filename: blob.filename,
    contentType: blob.contentType,
    sizeBytes: blob.sizeBytes,
    sha256: blob.sha256,
    status: blob.status,
    createdAt: blob.createdAt,
    uploadedAt: blob.uploadedAt,
    expiresAt: blob.expiresAt,
  };
}

export function contentDisposition(filename: string, disposition: 'inline' | 'attachment' = 'attachment'): string {
  let fallback = '';
  for (const ch of filename) {
    fallback += /^[A-Za-z0-9._ -]$/.test(ch) ? ch : '_';
  }
  let pct = '';
  for (const byte of utf8Encoder.encode(filename)) {
    const ch = String.fromCharCode(byte);
    pct += /^[A-Za-z0-9!#$&+\-.^_`|~]$/.test(ch)
      ? ch
      : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  const kind = disposition === 'inline' ? 'inline' : 'attachment';
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${pct}`;
}

function sha256HexToBase64(hex: string): string {
  let binary = '';
  for (let i = 0; i < hex.length; i += 2) {
    binary += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
  }
  return btoa(binary);
}

async function fetchFixtureBytes(url: string): Promise<Uint8Array | null> {
  try {
    const response = await fetch(url);
    if (response.ok) return new Uint8Array(await response.arrayBuffer());
  } catch {
    // Fall through: Bun tests cannot fetch the file:// fixture URL over HTTP.
  }
  if (url.startsWith('file://')) {
    const bun = (
      globalThis as { Bun?: { file: (input: URL) => { arrayBuffer: () => Promise<ArrayBuffer> } } }
    ).Bun;
    if (bun) {
      try {
        return new Uint8Array(await bun.file(new URL(url)).arrayBuffer());
      } catch {
        return null;
      }
    }
  }
  return null;
}

interface ByteRange {
  start: number;
  end: number;
}

/** Parses one `bytes=` range against `total`; `null` means malformed, so the caller ignores it. */
function parseByteRange(header: string, total: number): ByteRange | 'unsatisfiable' | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, startRaw, endRaw] = match;
  if (startRaw === '' && endRaw === '') return null;
  if (total === 0) return 'unsatisfiable';
  if (startRaw === '') {
    const suffix = Number(endRaw);
    if (suffix === 0) return 'unsatisfiable';
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number(startRaw);
  if (start >= total) return 'unsatisfiable';
  if (endRaw !== '' && start > Number(endRaw)) return 'unsatisfiable';
  const end = endRaw === '' ? total - 1 : Math.min(Number(endRaw), total - 1);
  return { start, end };
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  // Rejects bare on purpose: the browser client hashes before create and fails with the same
  // secure-context error first, so a UI user never reaches this handler to see the raw throw.
  const digest = await requireSubtle().digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function isValidContentType(value: string): boolean {
  const slash = value.indexOf('/');
  if (slash <= 0 || value.indexOf('/', slash + 1) !== -1) return false;
  return MEDIA_PART_RE.test(value.slice(0, slash)) && MEDIA_PART_RE.test(value.slice(slash + 1));
}

export function issueDemoBlobDownload(
  ctx: RequestContext,
  auditOrgId: string,
  blob: BlobRecord,
  actorId: string
): Response {
  if (blob.status !== 'ready') {
    return errorResponse('conflict', ctx.requestId);
  }
  const nowMs = Date.now();
  const expiresAt = new Date(nowMs + DOWNLOAD_TTL_MS).toISOString();
  const token = generateToken();
  ctx.store.chat.downloadTokens.set(token, {
    token,
    blobId: blob.id,
    expiresAtMs: nowMs + DOWNLOAD_TTL_MS,
  });
  ctx.store.audit(auditOrgId, 'blob.download_issued', 'blob', blob.id, undefined, actorId);

  return jsonResponse(
    {
      blob: toBlobResource(blob),
      download: {
        method: 'GET',
        url: `https://blobs.demo.invalid/demo-downloads/${blob.id}?token=${token}`,
        expiresAt,
      },
    },
    200,
    ctx.requestId,
    { 'Cache-Control': 'no-store' }
  );
}

export interface NewBlobFields {
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
}

/** Unknown-field and type errors of a create-blob body; `allowedKeys` widens the plain blob keys. */
export function createBlobShapeErrors(value: Record<string, unknown>, allowedKeys: Set<string>): FieldError[] {
  const shapeErrors = collectUnknownFields(value, allowedKeys);
  if (!('filename' in value) || typeof value.filename !== 'string') {
    shapeErrors.push(fieldError('/filename', 'invalid_type', 'filename must be a string.'));
  }
  if (!('contentType' in value) || typeof value.contentType !== 'string') {
    shapeErrors.push(fieldError('/contentType', 'invalid_type', 'contentType must be a string.'));
  }
  if (
    !('sizeBytes' in value) ||
    typeof value.sizeBytes !== 'number' ||
    !Number.isSafeInteger(value.sizeBytes)
  ) {
    shapeErrors.push(fieldError('/sizeBytes', 'invalid_type', 'sizeBytes must be an integer.'));
  }
  if (!('sha256' in value) || typeof value.sha256 !== 'string') {
    shapeErrors.push(fieldError('/sha256', 'invalid_type', 'sha256 must be a string.'));
  }
  return shapeErrors;
}

/** Field validation of a create-blob body whose shape already passed. */
export function createBlobFieldErrors(value: Record<string, unknown>): FieldError[] {
  const errors: FieldError[] = [];
  const filename = trimWhitespace(value.filename as string);
  if (filename.length === 0) {
    errors.push(fieldError('/filename', 'required', 'Must not be empty.'));
  } else if (charLength(filename) > MAX_FILENAME_CHARS) {
    errors.push(fieldError('/filename', 'too_long', 'Must be at most 255 characters.'));
  } else if (filename.includes('/') || filename.includes('\\') || hasControlChars(filename)) {
    errors.push(fieldError('/filename', 'invalid_format', 'Must not contain slashes or control characters.'));
  }

  const contentType = (value.contentType as string).toLowerCase();
  if (!isValidContentType(contentType)) {
    errors.push(fieldError('/contentType', 'invalid_format', 'Must be a valid media type such as application/pdf.'));
  }

  const sizeBytes = value.sizeBytes as number;
  if (sizeBytes < 1) {
    errors.push(fieldError('/sizeBytes', 'out_of_range', 'Must be at least 1 byte.'));
  }

  const rawSha = value.sha256 as string;
  if (!SHA256_RE.test(rawSha)) {
    errors.push(fieldError('/sha256', 'invalid_format', 'Must be 64 hexadecimal characters.'));
  }

  return errors;
}

/** The normalized fields of a validated create-blob body. */
export function newBlobFields(value: Record<string, unknown>): NewBlobFields {
  return {
    filename: trimWhitespace(value.filename as string),
    contentType: (value.contentType as string).toLowerCase(),
    sizeBytes: value.sizeBytes as number,
    sha256: (value.sha256 as string).toLowerCase(),
  };
}

export interface StoredPendingBlob {
  blob: BlobRecord;
  upload: {
    method: string;
    url: string;
    headers: { name: string; value: string }[];
    expiresAt: string;
  };
}

/** Stores one pending blob with its upload token and target, as `POST /v1/blobs` answers. */
export function storePendingBlob(
  ctx: RequestContext,
  caller: { orgId: string; userId: string },
  fields: NewBlobFields
): StoredPendingBlob {
  const { filename, contentType, sizeBytes, sha256 } = fields;
  const id = randomUuid();
  const nowMs = Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAtMs = nowMs + UPLOAD_TTL_MS;
  const expiresAt = new Date(expiresAtMs).toISOString();

  const blob: BlobRecord = {
    id,
    orgId: caller.orgId,
    ownerUserId: caller.userId,
    filename,
    contentType,
    sizeBytes,
    sha256,
    status: 'pending',
    createdAt,
    uploadedAt: null,
    expiresAt,
    expiresAtMs,
    stagedBytes: null,
    finalBytes: null,
    detectedType: null,
    sourceUrl: null,
  };
  ctx.store.chat.blobs.set(id, blob);

  const token = generateToken();
  ctx.store.chat.uploadTokens.set(token, { token, blobId: id, expiresAtMs });
  ctx.store.audit(caller.orgId, 'blob.created', 'blob', id);

  return {
    blob,
    upload: {
      method: 'PUT',
      url: `https://blobs.demo.invalid/demo-uploads/${id}?token=${token}`,
      headers: [
        { name: 'Content-Type', value: storageContentType(contentType) },
        { name: 'Content-Disposition', value: contentDisposition(filename) },
        { name: 'x-amz-checksum-sha256', value: sha256HexToBase64(sha256) },
      ],
      expiresAt,
    },
  };
}

export async function handleCreateBlob(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const parsed = await parseChatJsonBody(ctx.init, ctx.requestId, MAX_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return errorResponse('invalid_request', ctx.requestId);
  }

  const shapeErrors = createBlobShapeErrors(parsed.value, CREATE_BLOB_KEYS);
  if (shapeErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  const errors = createBlobFieldErrors(parsed.value);
  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const fields = newBlobFields(parsed.value);
  if (fields.sizeBytes > MAX_SIZE_BYTES) {
    return errorResponse('payload_too_large', ctx.requestId, {
      message: 'The file exceeds the maximum allowed size in bytes.',
    });
  }

  const { blob, upload } = storePendingBlob(ctx, caller, fields);
  return jsonResponse(
    { blob: toBlobResource(blob), upload },
    201,
    ctx.requestId,
    { 'Cache-Control': 'no-store' }
  );
}

export function handleGetBlob(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const id = parseUuid(ctx.params.id ?? '');
  if (!id) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Must be a valid UUID.')],
    });
  }

  const blob = ctx.store.chat.blobs.get(id);
  if (!blob || blob.orgId !== auth.caller.orgId) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (blob.ownerUserId !== auth.caller.userId) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  return jsonResponse({ blob: toBlobResource(blob) }, 200, ctx.requestId);
}

export function handleDeleteBlob(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const id = parseUuid(ctx.params.id ?? '');
  if (!id) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Must be a valid UUID.')],
    });
  }

  const blob = ctx.store.chat.blobs.get(id);
  if (!blob || blob.orgId !== auth.caller.orgId) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (blob.ownerUserId !== auth.caller.userId) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (blob.status === 'ready') {
    // W4-41: a ready blob nothing references cancels like a pending one, except its row and
    // bytes stay for the reclaim the server schedules; the reservation goes back at once and a
    // repeat cancel is the same success. The demo store has no reclaim job, so keeping the row
    // is the whole grace-period model. While anything references the blob it is a conflict and
    // the reservation stays, as the server's foreign keys answer.
    if (demoBlobInUse(ctx, blob.orgId, id)) {
      return errorResponse('conflict', ctx.requestId);
    }
    ctx.store.workspaceFiles.reservations.delete(id);
    // A repeat cancel writes nothing while its reclaim already waits (whoever scheduled it):
    // no second reclaim record and no second audit row, mirroring the server.
    if (ctx.store.workspaceFiles.reclaimCount(blob.orgId, id) > 0) {
      return noContentResponse(ctx.requestId);
    }
    ctx.store.workspaceFiles.recordReclaim(blob.orgId, id);
    ctx.store.audit(auth.caller.orgId, 'blob.cancelled', 'blob', id);
    return noContentResponse(ctx.requestId);
  }

  ctx.store.chat.blobs.delete(id);
  // A cancelled Workspace upload gives its quota reservation back with the blob.
  ctx.store.workspaceFiles.reservations.delete(id);
  for (const [token, rec] of ctx.store.chat.uploadTokens) {
    if (rec.blobId === id) ctx.store.chat.uploadTokens.delete(token);
  }
  ctx.store.audit(auth.caller.orgId, 'blob.cancelled', 'blob', id);
  return noContentResponse(ctx.requestId);
}

export async function handleCompleteBlob(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const id = parseUuid(ctx.params.id ?? '');
  if (!id) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Must be a valid UUID.')],
    });
  }

  const blob = ctx.store.chat.blobs.get(id);
  if (!blob || blob.orgId !== auth.caller.orgId) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (blob.ownerUserId !== auth.caller.userId) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  if (blob.status === 'ready') {
    return jsonResponse({ blob: toBlobResource(blob) }, 200, ctx.requestId);
  }
  if (blob.expiresAtMs <= Date.now() || !blob.stagedBytes) {
    return errorResponse('conflict', ctx.requestId);
  }
  if (blob.stagedBytes.byteLength !== blob.sizeBytes) {
    return errorResponse('conflict', ctx.requestId);
  }
  const actualSha = await computeSha256Hex(blob.stagedBytes);
  if (actualSha !== blob.sha256) {
    return errorResponse('conflict', ctx.requestId);
  }

  blob.detectedType = detectMediaType(blob.stagedBytes);
  blob.finalBytes = blob.stagedBytes;
  blob.stagedBytes = null;
  blob.status = 'ready';
  blob.uploadedAt = ctx.store.nowIso();
  const reservation = ctx.store.workspaceFiles.reservations.get(id);
  if (reservation) {
    reservation.expiresAtMs = Math.max(reservation.expiresAtMs, Date.now() + RESERVATION_EXTEND_MS);
  }
  ctx.store.audit(auth.caller.orgId, 'blob.uploaded', 'blob', id);

  return jsonResponse({ blob: toBlobResource(blob) }, 200, ctx.requestId);
}

export function handleDownloadBlob(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const id = parseUuid(ctx.params.id ?? '');
  if (!id) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Must be a valid UUID.')],
    });
  }

  const blob = ctx.store.chat.blobs.get(id);
  if (!blob || blob.orgId !== auth.caller.orgId) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (blob.ownerUserId !== auth.caller.userId) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  return issueDemoBlobDownload(ctx, auth.caller.orgId, blob, auth.caller.userId);
}

export async function handleDemoBlobUpload(ctx: RequestContext): Promise<Response> {
  const blobId = parseUuid(ctx.params.blobId ?? '');
  const token = parseRawQuery(ctx.rawQuery).values.get('token') ?? '';
  const tokenRec = ctx.store.chat.uploadTokens.get(token);
  if (!blobId || !tokenRec || tokenRec.blobId !== blobId || tokenRec.expiresAtMs <= Date.now()) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const blob = ctx.store.chat.blobs.get(blobId);
  if (!blob) {
    return errorResponse('not_found', ctx.requestId);
  }

  const headers = new Headers(ctx.init.headers);
  const reqType = (headers.get('content-type') ?? '').toLowerCase();
  const reqDisp = headers.get('content-disposition');
  const reqSha = headers.get('x-amz-checksum-sha256');
  if (
    reqType !== storageContentType(blob.contentType) ||
    reqDisp !== contentDisposition(blob.filename) ||
    reqSha !== sha256HexToBase64(blob.sha256)
  ) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const bytes =
    ctx.init.body === undefined || ctx.init.body === null
      ? new Uint8Array(0)
      : new Uint8Array(await new Response(ctx.init.body).arrayBuffer());

  if (bytes.byteLength !== blob.sizeBytes) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  blob.stagedBytes = bytes;
  return new Response(null, { status: 200, headers: { 'X-Request-Id': ctx.requestId } });
}

export async function handleDemoBlobDownload(ctx: RequestContext): Promise<Response> {
  const blobId = parseUuid(ctx.params.blobId ?? '');
  const token = parseRawQuery(ctx.rawQuery).values.get('token') ?? '';
  const tokenRec = ctx.store.chat.downloadTokens.get(token);
  if (!blobId || !tokenRec || tokenRec.blobId !== blobId || tokenRec.expiresAtMs <= Date.now()) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const blob = ctx.store.chat.blobs.get(blobId);
  if (!blob || blob.status !== 'ready') {
    return errorResponse('not_found', ctx.requestId);
  }
  if (!blob.finalBytes && blob.sourceUrl) {
    // Fixture bytes load on first download, so the app bundle does not carry them.
    const loaded = await fetchFixtureBytes(blob.sourceUrl);
    if (!loaded) return errorResponse('not_found', ctx.requestId);
    blob.finalBytes = loaded;
  }
  if (!blob.finalBytes) {
    return errorResponse('not_found', ctx.requestId);
  }

  const total = blob.finalBytes.byteLength;
  // The token is authoritative: on the server the disposition is signed into the presigned URL,
  // so editing `response-content-disposition` fails verification there. Never let the unverified
  // query parameter override what was issued — general blobs (no token disposition) are attachment.
  const disposition = contentDisposition(tokenRec.filename ?? blob.filename, tokenRec.disposition ?? 'attachment');
  const servedType = tokenRec.responseContentType ?? blob.contentType;
  const rangeHeader = new Headers(ctx.init.headers).get('range');
  const range = rangeHeader ? parseByteRange(rangeHeader, total) : null;
  if (range === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: {
        'Content-Range': `bytes */${total}`,
        'Accept-Ranges': 'bytes',
        'X-Request-Id': ctx.requestId,
      },
    });
  }
  if (range) {
    const slice = blob.finalBytes.slice(range.start, range.end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        'Content-Type': servedType,
        'Content-Disposition': disposition,
        'Content-Range': `bytes ${range.start}-${range.end}/${total}`,
        'Content-Length': String(slice.byteLength),
        'Accept-Ranges': 'bytes',
        'X-Request-Id': ctx.requestId,
      },
    });
  }
  const body = new Uint8Array(total);
  body.set(blob.finalBytes);
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': servedType,
      'Content-Disposition': disposition,
      'Content-Length': String(total),
      'Accept-Ranges': 'bytes',
      'X-Request-Id': ctx.requestId,
    },
  });
}
