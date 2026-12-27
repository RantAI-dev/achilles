// Work item images (`/v1/work-items/{itemId}/images*`) and `NewWorkItem.imageBlobIds`
// (crates/achilles-tasks/src/items/images.rs, crates/achilles-server/src/org/work/items/image_handlers.rs).
import type { BlobRecord } from '../../chatStore';
import {
  collectUnknownFields,
  errorResponse,
  fieldError,
  jsonResponse,
  parseUuid,
} from '../../http';
import type { RequestContext } from '../../handlers/auth';
import { MAX_SIZE_BYTES } from '../../handlers/blobs';
import { detectedTypeOf, issueFileDownload } from '../../handlers/workspaceFiles';
import { imageDimensions } from '../../handlers/workspaceImageDims';
import type { WorkItemImageRecord } from '../state';
import {
  conflict,
  invalidField,
  invalidFields,
  missing,
  openWork,
  parsePathId,
  requireItemEdit,
  requireItemRead,
  type WorkScope,
} from './access';
import { readJsonBody } from './bodies';

const MAX_ITEM_IMAGES = 100;
const MAX_CREATE_IMAGES = 20;
const MAX_SIDE_PX = 16_384;
const HEAD_MAX_BYTES = 1_048_576;
const REGISTER_KEYS = new Set(['blobId']);
const RASTER_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

export interface ProbedWorkImage {
  blobId: string;
  size: WorkItemImageRecord;
  sizeBytes: number;
}

function notAnImage(requestId: string, field: string): Response {
  return errorResponse('invalid_request', requestId, {
    errors: [
      fieldError(
        field,
        'invalid',
        'Use a JPEG, PNG, WebP or GIF image of at most 16384 by 16384 pixels.',
      ),
    ],
  });
}

function probeRaster(blob: BlobRecord): { width: number; height: number; contentType: string } | null {
  const type = detectedTypeOf(blob);
  if (!type || !RASTER_TYPES.has(type)) return null;
  const bytes = (blob.finalBytes ?? blob.headBytes ?? new Uint8Array(0)).subarray(0, HEAD_MAX_BYTES);
  const dims = imageDimensions(bytes);
  if (!dims) return null;
  if (dims.width < 1 || dims.width > MAX_SIDE_PX || dims.height < 1 || dims.height > MAX_SIDE_PX) {
    return null;
  }
  return { width: dims.width, height: dims.height, contentType: type };
}

function isBlobAlreadyCounted(work: WorkScope, blobId: string): boolean {
  const { store } = work.ctx;
  const orgId = work.caller.orgId;
  return store.workspaceFiles.holds(orgId, blobId) || work.state.hasImageBlob(blobId);
}

/** Validates and probes `NewWorkItem.imageBlobIds`. Any blob refusal maps to 400 on `/imageBlobIds`. */
export function probeCreateImages(
  work: WorkScope,
  rawIds: readonly string[],
): { ok: true; images: ProbedWorkImage[] } | { ok: false; response: Response } {
  const { requestId, store } = work.ctx;
  if (rawIds.length === 0) return { ok: true, images: [] };
  if (rawIds.length > MAX_CREATE_IMAGES) {
    return { ok: false, response: invalidField(requestId, '/imageBlobIds') };
  }
  const deduped: string[] = [];
  for (const raw of rawIds) {
    const id = parseUuid(raw);
    if (!id) return { ok: false, response: invalidField(requestId, '/imageBlobIds') };
    if (!deduped.includes(id)) deduped.push(id);
  }
  const probed: ProbedWorkImage[] = [];
  for (const blobId of deduped) {
    const blob = store.chat.blobs.get(blobId);
    if (
      !blob ||
      blob.orgId !== work.caller.orgId ||
      blob.ownerUserId !== work.caller.userId ||
      blob.status !== 'ready' ||
      blob.sizeBytes > MAX_SIZE_BYTES
    ) {
      return { ok: false, response: invalidField(requestId, '/imageBlobIds') };
    }
    const raster = probeRaster(blob);
    if (!raster) {
      return { ok: false, response: invalidField(requestId, '/imageBlobIds') };
    }
    probed.push({
      blobId,
      size: { width: raster.width, height: raster.height },
      sizeBytes: blob.sizeBytes,
    });
  }
  return { ok: true, images: probed };
}

/** Checks org quota for `probed` before item creation so quota failures abort cleanly. */
export function checkCreateImagesQuota(work: WorkScope, probed: readonly ProbedWorkImage[]): Response | null {
  if (probed.length === 0) return null;
  const { store, requestId } = work.ctx;
  const orgId = work.caller.orgId;
  let additionalBytes = 0;
  for (const entry of probed) {
    const hasRes = store.workspaceFiles.reservations.get(entry.blobId)?.orgId === orgId;
    if (!hasRes && !isBlobAlreadyCounted(work, entry.blobId)) {
      additionalBytes += entry.sizeBytes;
    }
  }
  if (additionalBytes > 0 && !store.workspaceFiles.fitsAfterPrune(store, orgId, additionalBytes)) {
    return errorResponse('workspace_storage_limit_reached', requestId);
  }
  return null;
}

/** Attaches pre-validated images to a newly created item and consumes any upload reservations. */
export function registerImagesInCreate(
  work: WorkScope,
  itemId: string,
  probed: readonly ProbedWorkImage[],
): void {
  const { store } = work.ctx;
  const orgId = work.caller.orgId;
  for (const entry of probed) {
    const reservation = store.workspaceFiles.reservations.get(entry.blobId);
    if (reservation && reservation.orgId === orgId) {
      store.workspaceFiles.reservations.delete(entry.blobId);
    }
    work.state.addImage(itemId, entry.blobId, entry.size);
    store.audit(orgId, 'work.item_image_added', 'work_item', itemId, {
      blobId: entry.blobId,
      sizeBytes: entry.sizeBytes,
    });
  }
}

export async function handleRegisterWorkItemImage(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;

  const errors = collectUnknownFields(body.body, REGISTER_KEYS);
  const blobId = typeof body.body.blobId === 'string' ? parseUuid(body.body.blobId) : null;
  if (blobId === null) {
    errors.push(fieldError('/blobId', 'invalid', 'Use a valid UUID.'));
  }
  if (errors.length > 0 || blobId === null) {
    return invalidFields(ctx.requestId, errors);
  }

  const itemRes = requireItemEdit(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const row = itemRes.item;
  if (row.isArchived) return conflict(ctx.requestId);

  const existing = work.state.images.get(row.id)?.get(blobId);
  const blob = ctx.store.chat.blobs.get(blobId);
  if (existing) {
    if (!blob || blob.orgId !== work.caller.orgId) return missing(ctx.requestId);
    if (blob.status !== 'ready') return conflict(ctx.requestId);
    const type = detectedTypeOf(blob);
    if (!type || !RASTER_TYPES.has(type)) return notAnImage(ctx.requestId, '/blobId');
    return jsonResponse(
      {
        blobId,
        width: existing.width,
        height: existing.height,
        contentType: type,
        sizeBytes: blob.sizeBytes,
      },
      200,
      ctx.requestId,
    );
  }

  if (!blob || blob.orgId !== work.caller.orgId || blob.ownerUserId !== work.caller.userId) {
    return missing(ctx.requestId);
  }
  if (blob.status !== 'ready') return conflict(ctx.requestId);
  if (blob.sizeBytes > MAX_SIZE_BYTES) return errorResponse('payload_too_large', ctx.requestId);
  const raster = probeRaster(blob);
  if (!raster) return notAnImage(ctx.requestId, '/blobId');
  if ((work.state.images.get(row.id)?.size ?? 0) >= MAX_ITEM_IMAGES) {
    return conflict(ctx.requestId);
  }

  const files = ctx.store.workspaceFiles;
  const reservation = files.reservations.get(blobId);
  const hasReservation = reservation !== undefined && reservation.orgId === work.caller.orgId;
  if (!hasReservation && !isBlobAlreadyCounted(work, blobId)) {
    if (!files.fitsAfterPrune(ctx.store, work.caller.orgId, blob.sizeBytes)) {
      return errorResponse('workspace_storage_limit_reached', ctx.requestId);
    }
  }
  if (hasReservation) files.reservations.delete(blobId);

  work.state.addImage(row.id, blobId, { width: raster.width, height: raster.height });
  ctx.store.audit(work.caller.orgId, 'work.item_image_added', 'work_item', row.id, {
    blobId,
    sizeBytes: blob.sizeBytes,
  });
  return jsonResponse(
    {
      blobId,
      width: raster.width,
      height: raster.height,
      contentType: raster.contentType,
      sizeBytes: blob.sizeBytes,
    },
    201,
    ctx.requestId,
  );
}

export function handleDownloadWorkItemImage(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const blobId = parsePathId(ctx, 'blobId');
  if (!blobId.ok) return blobId.response;

  const itemRes = requireItemRead(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  if (!work.state.images.get(itemId.id)?.has(blobId.id)) {
    return missing(ctx.requestId);
  }
  const blob = ctx.store.chat.blobs.get(blobId.id);
  if (!blob || blob.orgId !== work.caller.orgId) {
    return missing(ctx.requestId);
  }
  return issueFileDownload(ctx, work.caller, blob, 'inline', null);
}
