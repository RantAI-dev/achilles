// Door 1's uploads in parts: the Workspace start, the `/v1/blobs/multipart` routes of the person who
// started it, and the presigned part PUT they hand out.
import { fileFieldErrors, fileShapeErrors, newFileFields } from '../blobFields';
import {
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  generateToken,
  jsonResponse,
  noContentResponse,
  parseRawQuery,
  parseUuid,
} from '../http';
import {
  closeUpload,
  findUpload,
  MAX_MULTIPART_BYTES,
  MAX_OPEN_UPLOADS,
  PART_SIZE_BYTES,
  PART_URL_TTL_MS,
  UPLOAD_LIFETIME_MS,
  type DemoMultipartUpload,
} from '../multipartStore';
import { scheduleCheck } from '../multipartVerify';
import { readWorkspaceBody } from '../workspaceBody';
import type { MultipartUpload } from '../../api/clients/multipartUploads';
import { randomUuid } from '../../lib/randomUuid';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { computeSha256Hex } from './blobs';
import { isPlainObject } from './chatShared';
import { parseTargetId, uploadSpaceRefusal } from './workspaceFiles';

const START_KEYS = new Set(['filename', 'contentType', 'sizeBytes', 'spaceId']);
const PARTS_KEYS = new Set(['partNumbers']);
const COMPLETE_KEYS = new Set(['parts']);
const COMPLETE_PART_KEYS = new Set(['partNumber', 'etag']);
const MAX_URLS_PER_CALL = 100;
const MAX_U32 = 0xffff_ffff;
/** The `Retry-After` of the server's `BlobError::TooManyUploads`. */
const TOO_MANY_UPLOADS_RETRY_SECONDS = 60;
/** 512 numbered ETags do not fit the 16 KiB every other blob route allows. */
const COMPLETE_BODY_MAX_BYTES = 128 * 1024;
const ETAG_RE = /^("?)[0-9a-fA-F]{1,120}(-\d{1,5})?\1$/;
const NO_STORE = { 'Cache-Control': 'no-store' };

function invalid(requestId: string, errors: FieldError[]): Response {
  return errorResponse('invalid_request', requestId, { errors });
}

function toUpload(ctx: RequestContext, upload: DemoMultipartUpload): MultipartUpload {
  const { multipart } = ctx.store.workspaceFiles;
  const stored = [...upload.parts.entries()].sort(([a], [b]) => a - b);
  return {
    blobId: upload.blobId,
    filename: upload.filename,
    contentType: upload.contentType,
    sizeBytes: upload.sizeBytes,
    state: upload.state,
    partSizeBytes: PART_SIZE_BYTES,
    partCount: multipart.partCount(upload),
    uploadedParts:
      upload.state === 'open'
        ? stored.map(([partNumber, part]) => ({ partNumber, sizeBytes: part.blob.size, etag: part.etag }))
        : [],
    createdAt: new Date(upload.createdAtMs).toISOString(),
    expiresAt: new Date(upload.expiresAtMs).toISOString(),
  };
}

function uploadAnswer(ctx: RequestContext, upload: DemoMultipartUpload, status: number): Response {
  return jsonResponse({ upload: toUpload(ctx, upload) }, status, ctx.requestId, NO_STORE);
}

// The checks run in the order of `handleCreateWorkspaceUpload`, then the open-upload limit.
export async function handleStartMultipartUpload(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const caller: CallerContext = auth.caller;
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;

  const shapeErrors = fileShapeErrors(obj, START_KEYS);
  if (shapeErrors.length > 0) return invalid(ctx.requestId, shapeErrors);
  const space = parseTargetId(obj.spaceId, '/spaceId', ctx.requestId);
  if (!space.ok) return space.response;
  const refusal = uploadSpaceRefusal(ctx, caller, space.id);
  if (refusal) return refusal;
  const fieldErrors = fileFieldErrors(obj);
  if (fieldErrors.length > 0) return invalid(ctx.requestId, fieldErrors);
  const fields = newFileFields(obj);
  if (fields.sizeBytes > MAX_MULTIPART_BYTES) {
    return errorResponse('payload_too_large', ctx.requestId, {
      message: 'The file exceeds the maximum allowed size in bytes.',
    });
  }
  const files = ctx.store.workspaceFiles;
  if (!files.fitsAfterPrune(ctx.store, caller.orgId, fields.sizeBytes)) {
    return errorResponse('workspace_storage_limit_reached', ctx.requestId);
  }
  if (files.multipart.openCount(caller.orgId, caller.userId) >= MAX_OPEN_UPLOADS) {
    return errorResponse('rate_limited', ctx.requestId, { retryAfter: TOO_MANY_UPLOADS_RETRY_SECONDS });
  }

  const blobId = randomUuid();
  const now = Date.now();
  const expiresAtMs = now + UPLOAD_LIFETIME_MS;
  const upload: DemoMultipartUpload = {
    blobId,
    orgId: caller.orgId,
    userId: caller.userId,
    ...fields,
    state: 'open',
    createdAtMs: now,
    expiresAtMs,
    parts: new Map(),
    goneAtMs: null,
  };
  files.multipart.uploads.set(blobId, upload);
  ctx.store.chat.blobs.set(blobId, {
    id: blobId,
    orgId: caller.orgId,
    ownerUserId: caller.userId,
    ...fields,
    sha256: '',
    status: 'pending',
    createdAt: new Date(now).toISOString(),
    uploadedAt: null,
    expiresAt: new Date(expiresAtMs).toISOString(),
    expiresAtMs,
    stagedBytes: null,
    finalBytes: null,
    detectedType: null,
    sourceUrl: null,
  });
  files.reservations.set(blobId, { orgId: caller.orgId, blobId, sizeBytes: fields.sizeBytes, expiresAtMs });
  ctx.store.audit(caller.orgId, 'blob.created', 'blob', blobId);
  return uploadAnswer(ctx, upload, 201);
}

type Found = { ok: true; upload: DemoMultipartUpload } | { ok: false; response: Response };

/** The path's upload, or 404 for anyone but the person who started it. */
function ownUpload(ctx: RequestContext, caller: CallerContext, id: string): Found {
  const upload = findUpload(ctx.store, id);
  if (!upload || upload.orgId !== caller.orgId || upload.userId !== caller.userId) {
    return { ok: false, response: errorResponse('not_found', ctx.requestId) };
  }
  return { ok: true, upload };
}

type Read = { ok: true; caller: CallerContext; id: string } | { ok: false; response: Response };

function readPath(ctx: RequestContext): Read {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return { ok: false, response: auth.response };
  const id = parseUuid(ctx.params.id ?? '');
  if (!id) {
    return { ok: false, response: invalid(ctx.requestId, [fieldError('id', 'invalid_format', 'Must be a valid UUID.')]) };
  }
  return { ok: true, caller: auth.caller, id };
}

export function handleGetMultipartUpload(ctx: RequestContext): Response {
  const path = readPath(ctx);
  if (!path.ok) return path.response;
  const found = ownUpload(ctx, path.caller, path.id);
  return found.ok ? uploadAnswer(ctx, found.upload, 200) : found.response;
}

export function handleAbortMultipartUpload(ctx: RequestContext): Response {
  const path = readPath(ctx);
  if (!path.ok) return path.response;
  const found = ownUpload(ctx, path.caller, path.id);
  if (!found.ok) return found.response;
  const { upload } = found;
  if (upload.state === 'aborted') return noContentResponse(ctx.requestId);
  if (upload.state !== 'open') return errorResponse('conflict', ctx.requestId);
  closeUpload(ctx.store, upload, 'aborted');
  ctx.store.audit(path.caller.orgId, 'blob.cancelled', 'blob', upload.blobId);
  return noContentResponse(ctx.requestId);
}

const isU32 = (value: unknown): boolean =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_U32;

// The server refuses a body of the wrong shape before it looks the upload up, so these answer
// everyone alike; a rule that needs the upload comes after the lookup.
function partsShapeErrors(obj: Record<string, unknown>): FieldError[] {
  const errors = collectUnknownFields(obj, PARTS_KEYS);
  if (!Array.isArray(obj.partNumbers) || !obj.partNumbers.every(isU32)) {
    errors.push(fieldError('/partNumbers', 'invalid', 'Give a list of part numbers.'));
  }
  return errors;
}

/** 1 to 100 different part numbers of this upload. */
function partNumbersError(numbers: number[], partCount: number): FieldError | null {
  const ok =
    numbers.length >= 1 &&
    numbers.length <= MAX_URLS_PER_CALL &&
    numbers.every((n) => n >= 1 && n <= partCount) &&
    new Set(numbers).size === numbers.length;
  return ok
    ? null
    : fieldError('/partNumbers', 'invalid', `Give 1 to 100 different part numbers from 1 to ${partCount}.`);
}

export async function handleGetPartUrls(ctx: RequestContext): Promise<Response> {
  const path = readPath(ctx);
  if (!path.ok) return path.response;
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const shapeErrors = partsShapeErrors(read.obj);
  if (shapeErrors.length > 0) return invalid(ctx.requestId, shapeErrors);
  const found = ownUpload(ctx, path.caller, path.id);
  if (!found.ok) return found.response;
  const { upload } = found;
  const { multipart } = ctx.store.workspaceFiles;

  const partNumbers = read.obj.partNumbers as number[];
  const numbersError = partNumbersError(partNumbers, multipart.partCount(upload));
  if (numbersError) return invalid(ctx.requestId, [numbersError]);
  if (upload.state !== 'open' || upload.expiresAtMs <= Date.now()) return errorResponse('conflict', ctx.requestId);

  const expiresAtMs = Date.now() + PART_URL_TTL_MS;
  const parts = partNumbers.map((partNumber) => {
    const token = generateToken();
    multipart.partTokens.set(token, { blobId: upload.blobId, partNumber, expiresAtMs });
    return {
      partNumber,
      url: `https://blobs.demo.invalid/demo-parts/${upload.blobId}/${partNumber}?token=${token}`,
      sizeBytes: multipart.partSize(upload, partNumber),
    };
  });
  return jsonResponse({ parts, expiresAt: new Date(expiresAtMs).toISOString() }, 200, ctx.requestId, NO_STORE);
}

type ClaimedPart = { partNumber: number; etag: string };

function completeShapeErrors(obj: Record<string, unknown>): FieldError[] {
  const errors = collectUnknownFields(obj, COMPLETE_KEYS);
  const ok =
    Array.isArray(obj.parts) &&
    obj.parts.every(
      (part) =>
        isPlainObject(part) &&
        collectUnknownFields(part, COMPLETE_PART_KEYS).length === 0 &&
        isU32(part.partNumber) &&
        typeof part.etag === 'string'
    );
  if (!ok) errors.push(fieldError('/parts', 'invalid', 'Give a list of parts, each with its number and ETag.'));
  return errors;
}

/** Exactly parts 1 to `partCount` in order, each with an ETag in S3's syntax. */
function namesEveryPart(parts: ClaimedPart[], partCount: number): boolean {
  return parts.length === partCount && parts.every((part, i) => part.partNumber === i + 1 && ETAG_RE.test(part.etag));
}

const unquoted = (etag: string): string => etag.replaceAll('"', '');

export async function handleCompleteMultipartUpload(ctx: RequestContext): Promise<Response> {
  const path = readPath(ctx);
  if (!path.ok) return path.response;
  const read = await readWorkspaceBody(ctx, COMPLETE_BODY_MAX_BYTES);
  if (!read.ok) return read.response;
  const shapeErrors = completeShapeErrors(read.obj);
  if (shapeErrors.length > 0) return invalid(ctx.requestId, shapeErrors);
  const found = ownUpload(ctx, path.caller, path.id);
  if (!found.ok) return found.response;
  const { upload } = found;
  const { multipart } = ctx.store.workspaceFiles;

  // A settled upload answers before its list is judged, as on the server.
  if (upload.state === 'ready') return uploadAnswer(ctx, upload, 200);
  if (upload.state === 'completing' || upload.state === 'verifying') return uploadAnswer(ctx, upload, 202);
  if (upload.state !== 'open' || upload.expiresAtMs <= Date.now()) return errorResponse('conflict', ctx.requestId);

  const claimed = read.obj.parts as ClaimedPart[];
  const partCount = multipart.partCount(upload);
  if (!namesEveryPart(claimed, partCount)) {
    const message = `Give parts 1 to ${partCount} in order, each with its ETag.`;
    return invalid(ctx.requestId, [fieldError('/parts', 'invalid', message)]);
  }

  // A missing part or another ETag: the client reads `GET` to see what storage has.
  const matches = claimed.every(({ partNumber, etag }) => {
    const stored = upload.parts.get(partNumber);
    return stored !== undefined && unquoted(stored.etag) === unquoted(etag);
  });
  if (!matches) return errorResponse('conflict', ctx.requestId);

  upload.state = 'completing';
  multipart.dropPartTokens(upload.blobId);
  // The contract store has no timer: its tests step the check with `advanceScheduledJobs`.
  if (ctx.browserSession.enabled) scheduleCheck(ctx.store, upload.blobId);
  return uploadAnswer(ctx, upload, 202);
}

/** The fetch failure a browser gets when storage answers without CORS headers, or not at all. */
function unreadable(): TypeError {
  return new TypeError('Failed to fetch');
}

// The presigned `UploadPart` target. The body is kept as it came when it is a Blob, so a file
// picked from disk is referenced rather than copied into memory.
export async function handleDemoPartUpload(ctx: RequestContext): Promise<Response> {
  const { multipart } = ctx.store.workspaceFiles;
  if (multipart.refuseNextPart) {
    multipart.refuseNextPart = false;
    throw unreadable();
  }
  const token = parseRawQuery(ctx.rawQuery).values.get('token') ?? '';
  const record = multipart.partTokens.get(token);
  const blobId = parseUuid(ctx.params.blobId ?? '');
  const partNumber = Number(ctx.params.partNumber);
  if (!record || record.blobId !== blobId || record.partNumber !== partNumber) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  // R2 refuses an old URL without CORS headers, so the page sees no answer at all.
  if (record.expiresAtMs <= Date.now()) throw unreadable();

  const upload = multipart.uploads.get(record.blobId);
  if (!upload || upload.state !== 'open') return errorResponse('not_found', ctx.requestId);
  const body = ctx.init.body;
  const blob = body instanceof Blob ? body : await new Response(body ?? null).blob();
  if (blob.size !== multipart.partSize(upload, partNumber)) return errorResponse('permission_denied', ctx.requestId);

  const sha256 = await computeSha256Hex(new Uint8Array(await blob.arrayBuffer()));
  // Completed, aborted or reset while the part was read: storage has no such upload any more.
  if (multipart.uploads.get(record.blobId) !== upload || upload.state !== 'open') {
    return errorResponse('not_found', ctx.requestId);
  }
  const etag = `"${sha256}"`;
  upload.parts.set(partNumber, { blob, sha256, etag });
  return new Response(null, { status: 200, headers: { ETag: etag, 'X-Request-Id': ctx.requestId } });
}

type RouteHandler = (ctx: RequestContext) => Response | Promise<Response>;

/** `/v1/blobs/multipart` names no upload, and must not be read as a blob id. */
const noSuchUpload: RouteHandler = (ctx) => errorResponse('not_found', ctx.requestId);

/** `[pattern, caller, methods]` rows for `transport.ts`, ahead of `/v1/blobs/:id`. */
export const MULTIPART_ROUTE_SPECS: [string, boolean, Record<string, RouteHandler>][] = [
  ['/v1/workspace/uploads/multipart', true, { POST: handleStartMultipartUpload }],
  ['/v1/blobs/multipart', false, { GET: noSuchUpload, DELETE: noSuchUpload }],
  ['/v1/blobs/multipart/:id', true, { GET: handleGetMultipartUpload, DELETE: handleAbortMultipartUpload }],
  ['/v1/blobs/multipart/:id/parts', true, { POST: handleGetPartUrls }],
  ['/v1/blobs/multipart/:id/complete', true, { POST: handleCompleteMultipartUpload }],
  ['/demo-parts/:blobId/:partNumber', false, { PUT: handleDemoPartUpload }],
];
