import type { BlobRecord } from '../chatStore';
import { errorResponse, fieldError, jsonResponse, parseRawQuery, parseUuid } from '../http';
import { detectMediaType } from '../../lib/mediaSniff';
import { randomUuid } from '../../lib/randomUuid';
import { assetAccess, toAssetResponse, viewedAsset } from '../workspaceAccess';
import type { FileVersionRecord } from '../workspaceFiles';
import type { AssetRecord } from '../workspaceStore';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { computeSha256Hex } from './blobs';
import { detectedTypeOf, invalid, storageLimit } from './workspaceFiles';
import { withinThumbnailCap } from './workspaceImageDims';

const THUMBNAIL_MAX_BYTES = 262_144;
const UPLOAD_TTL_MS = 900 * 1000;

async function readBodyBytes(init: RequestInit): Promise<Uint8Array> {
  if (init.body === undefined || init.body === null) return new Uint8Array(0);
  return new Uint8Array(await new Response(init.body).arrayBuffer());
}

type Judged =
  | { ok: true; asset: AssetRecord; version: FileVersionRecord }
  | { ok: false; response: Response };

/** Whether the caller may set a thumbnail drawn from `drawnFrom` on this asset, as the store is now. */
function judgeThumbnail(ctx: RequestContext, caller: CallerContext, assetId: string, drawnFrom: string | null): Judged {
  const refuse = (code: 'not_found' | 'permission_denied' | 'asset_trashed' | 'conflict'): Judged => ({
    ok: false,
    response: errorResponse(code, ctx.requestId),
  });
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return refuse('not_found');
  const role = assetAccess(ctx.store, asset, caller).role;
  if (role !== 'owner' && role !== 'editor') return refuse('permission_denied');
  if (asset.trashedAt !== null) return refuse('asset_trashed');
  if (asset.kind !== 'file') return refuse('conflict');
  const version = ctx.store.workspaceFiles.versionsByAsset.get(asset.id);
  if (!version) return refuse('conflict');
  const fileBlob = ctx.store.chat.blobs.get(version.blobId);
  const detected = fileBlob ? detectedTypeOf(fileBlob) : null;
  if (!detected || !detected.startsWith('image/')) return refuse('conflict');
  // A tab of the previous release names no version, so it may reach version 1 only.
  const drawnFromCurrent = drawnFrom === null ? version.versionNumber === 1 : drawnFrom === version.id;
  return drawnFromCurrent ? { ok: true, asset, version } : refuse('conflict');
}

// crates/achilles-server/src/workspace/files.rs set_asset_thumbnail (ids before any lookup,
// permission and version before the body is read, the byte cap while reading, then type and
// dimensions on /body), and crates/achilles-workspace/src/files/thumbnail.rs prepare_thumbnail_at.
export async function handleSetAssetThumbnail(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const caller = auth.caller;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) {
    return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  }
  const rawVersionId = parseRawQuery(ctx.rawQuery).values.get('versionId');
  const drawnFrom = rawVersionId === undefined ? null : parseUuid(rawVersionId);
  if (rawVersionId !== undefined && !drawnFrom) {
    return invalid(ctx.requestId, [fieldError('/versionId', 'invalid', 'Use a valid UUID.')]);
  }
  const judged = judgeThumbnail(ctx, caller, assetId, drawnFrom);
  if (!judged.ok) return judged.response;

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

  const sha256 = await computeSha256Hex(bytes);
  // The server's commit judges again, so nothing is stored for a file that changed while the body
  // was read or hashed. Nothing is awaited from here on.
  const again = judgeThumbnail(ctx, caller, assetId, drawnFrom);
  if (!again.ok) return again.response;
  const { asset, version } = again;
  if (version.id !== judged.version.id) return errorResponse('conflict', ctx.requestId);

  const nowMs = Date.now();
  const thumbnailId = randomUuid();
  const thumbnail: BlobRecord = {
    id: thumbnailId,
    orgId: caller.orgId,
    ownerUserId: caller.userId,
    filename: declared === 'image/webp' ? 'thumbnail.webp' : 'thumbnail.jpg',
    contentType: declared,
    sizeBytes: bytes.byteLength,
    sha256,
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
