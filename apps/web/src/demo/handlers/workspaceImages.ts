import type { BlobRecord } from '../chatStore';
import { collectUnknownFields, errorResponse, type FieldError, fieldError, jsonResponse, parseUuid } from '../http';
import type { AssetImageRecord } from '../workspaceFiles';
import { assetAccess, viewedAsset } from '../workspaceAccess';
import { readWorkspaceBody } from '../workspaceBody';
import type { AssetRecord } from '../workspaceStore';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { MAX_SIZE_BYTES } from './blobs';
import { detectedTypeOf, issueFileDownload } from './workspaceFiles';
import { imageDimensions } from './workspaceImageDims';

const REGISTER_KEYS = new Set(['blobId', 'sourceAssetId']);
const RASTER_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const MAX_SIDE_PX = 16_384;
/** As many bytes of the object as the server reads to find a frame header. */
const HEAD_MAX_BYTES = 1_048_576;
const RESERVATION_MS = 60 * 60 * 1000;

function invalid(requestId: string, errors: FieldError[]): Response {
  return errorResponse('invalid_request', requestId, { errors });
}

function holdsImages(asset: AssetRecord): boolean {
  return asset.kind === 'doc' || asset.kind === 'slide';
}

/** The asset's refusal for a registration, in the order of `check_upload_target`. */
function registerRefusal(ctx: RequestContext, caller: CallerContext, asset: AssetRecord): Response | null {
  // Not the role: an owner holds editor on their My Drive document only, and `canRename` says so.
  if (!assetAccess(ctx.store, asset, caller).canRename) return errorResponse('permission_denied', ctx.requestId);
  if (!holdsImages(asset)) return errorResponse('conflict', ctx.requestId);
  if (asset.trashedAt !== null) return errorResponse('asset_trashed', ctx.requestId);
  return null;
}

/** The record to paste: `sourceId` is a live Doc or Slide the caller views that has the image. */
function pastedImage(
  ctx: RequestContext,
  caller: CallerContext,
  sourceId: string | null,
  blobId: string,
): AssetImageRecord | undefined {
  if (sourceId === null) return undefined;
  const source = viewedAsset(ctx.store, caller, sourceId);
  if (!source || !holdsImages(source) || source.trashedAt !== null) return undefined;
  return ctx.store.workspaceFiles.imagesByAsset.get(source.id)?.get(blobId);
}

/** The pixel size from the object's head, or null when it is not a raster image within the cap. */
function probeSize(blob: BlobRecord): { width: number; height: number } | null {
  const size = imageDimensions((blob.finalBytes ?? blob.headBytes ?? new Uint8Array(0)).subarray(0, HEAD_MAX_BYTES));
  if (!size) return null;
  const { width, height } = size;
  return width >= 1 && width <= MAX_SIDE_PX && height >= 1 && height <= MAX_SIDE_PX ? size : null;
}

/**
 * Makes the image count against the org quota exactly once: an existing reservation is kept for at
 * least an hour, a blob a file version references already counts, and any other blob takes a new
 * one-hour reservation. False when the org has no room for it.
 */
function countImage(ctx: RequestContext, caller: CallerContext, blob: BlobRecord): boolean {
  const files = ctx.store.workspaceFiles;
  const expiresAtMs = Date.now() + RESERVATION_MS;
  const reservation = files.reservations.get(blob.id);
  if (reservation) {
    reservation.expiresAtMs = Math.max(reservation.expiresAtMs, expiresAtMs);
    return true;
  }
  const referenced = [...files.versionsByAsset.values()].some(
    (version) => version.orgId === caller.orgId && (version.blobId === blob.id || version.thumbnailBlobId === blob.id),
  );
  if (referenced) return true;
  if (!files.fitsAfterPrune(ctx.store, caller.orgId, blob.sizeBytes)) return false;
  files.reservations.set(blob.id, { orgId: caller.orgId, blobId: blob.id, sizeBytes: blob.sizeBytes, expiresAtMs });
  return true;
}

function imageAnswer(ctx: RequestContext, blob: BlobRecord, image: AssetImageRecord, status: 200 | 201): Response {
  return jsonResponse(
    {
      blobId: blob.id,
      width: image.width,
      height: image.height,
      contentType: detectedTypeOf(blob),
      sizeBytes: blob.sizeBytes,
    },
    status,
    ctx.requestId,
  );
}

// POST /v1/workspace/assets/{assetId}/images. No await follows the body read, so what is judged
// here still holds when the registration is written.
export async function handleRegisterAssetImage(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const caller = auth.caller;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;

  const errors = collectUnknownFields(obj, REGISTER_KEYS);
  const blobId = typeof obj.blobId === 'string' ? parseUuid(obj.blobId) : null;
  if (blobId === null) errors.push(fieldError('/blobId', 'invalid', 'Use a valid UUID.'));
  const sourceId = typeof obj.sourceAssetId === 'string' ? parseUuid(obj.sourceAssetId) : null;
  if (sourceId === null && obj.sourceAssetId !== undefined && obj.sourceAssetId !== null) {
    errors.push(fieldError('/sourceAssetId', 'invalid', 'Use a valid UUID.'));
  }
  if (errors.length > 0 || blobId === null) return invalid(ctx.requestId, errors);

  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  const refusal = registerRefusal(ctx, caller, asset);
  if (refusal) return refusal;

  const blob = ctx.store.chat.blobs.get(blobId);
  if (!blob || blob.orgId !== caller.orgId) return errorResponse('not_found', ctx.requestId);
  const existing = ctx.store.workspaceFiles.imagesByAsset.get(asset.id)?.get(blobId);
  if (existing) {
    if (!countImage(ctx, caller, blob)) return errorResponse('workspace_storage_limit_reached', ctx.requestId);
    return imageAnswer(ctx, blob, existing, 200);
  }

  const pasted = blob.ownerUserId === caller.userId ? undefined : pastedImage(ctx, caller, sourceId, blobId);
  if (blob.ownerUserId !== caller.userId && !pasted) return errorResponse('not_found', ctx.requestId);
  if (blob.status !== 'ready') return errorResponse('conflict', ctx.requestId);
  if (blob.sizeBytes > MAX_SIZE_BYTES) return errorResponse('payload_too_large', ctx.requestId);
  const type = detectedTypeOf(blob);
  const size = type !== null && RASTER_TYPES.has(type) ? (pasted ?? probeSize(blob)) : null;
  if (!size) {
    return invalid(ctx.requestId, [
      fieldError('/blobId', 'invalid', 'Use a JPEG, PNG, WebP or GIF image of at most 16384 by 16384 pixels.'),
    ]);
  }
  if (!countImage(ctx, caller, blob)) return errorResponse('workspace_storage_limit_reached', ctx.requestId);
  const image: AssetImageRecord = { orgId: caller.orgId, width: size.width, height: size.height };
  ctx.store.workspaceFiles.addImage(asset.id, blobId, image);
  ctx.store.audit(caller.orgId, 'workspace.image_added', 'asset', asset.id, { blobId });
  return imageAnswer(ctx, blob, image, 201);
}

// GET /v1/workspace/assets/{assetId}/images/{blobId}/download: viewer (404), kind, Trash, then the
// registration. Every id this asset has not registered is the same 404, whoever owns it.
export function handleDownloadAssetImage(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const caller = auth.caller;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  const blobId = parseUuid(ctx.params.blobId ?? '');
  if (!blobId) return invalid(ctx.requestId, [fieldError('/blobId', 'invalid', 'Use a valid UUID.')]);

  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (!holdsImages(asset)) return errorResponse('conflict', ctx.requestId);
  if (asset.trashedAt !== null) return errorResponse('asset_trashed', ctx.requestId);
  const registered = ctx.store.workspaceFiles.imagesByAsset.get(asset.id)?.has(blobId);
  const blob = registered ? ctx.store.chat.blobs.get(blobId) : undefined;
  if (!blob) return errorResponse('not_found', ctx.requestId);
  return issueFileDownload(ctx, caller, blob, 'inline', null);
}
