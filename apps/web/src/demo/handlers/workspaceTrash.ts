import { isClosedKind } from '../../lib/closedKinds';
import { randomUuid } from '../../lib/randomUuid';
import { errorResponse, fieldError, jsonResponse, noContentResponse, parseRawQuery, parseUuid } from '../http';
import { publishAssetTrashed } from '../accessRevokedEvents';
import { assetRelation, spaceOf, toAssetResponse, viewedAsset } from '../workspaceAccess';
import { decodeWorkspaceCursor, encodeWorkspaceCursor } from '../workspaceLists';
import type { AssetRecord } from '../workspaceStore';
import { getResourceExtras } from '../work/resources/state';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';

/** The largest integer a JSON number holds exactly; an unconfigured quota clamps to it, as the server does. */
const MAX_EXACT_JSON_INTEGER = 9_007_199_254_740_991;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
/** Empty Trash purges at most this many assets in one call, as the server does. */
const EMPTY_TRASH_LIMIT = 500;
const EMPTY_TRASH_SCOPE = 'empty_trash';

/**
 * Whether `caller` may trash, restore or purge `asset`: its owner, or a manager of its Space
 * (crates/achilles-workspace/src/assets/trash.rs `may_trash_on`). A direct editor grant never
 * qualifies, and in My Drive only the owner does. A guest owner inside a Space qualifies only
 * with viewer standing on the asset (through the Space or a direct grant), so a revoked guest
 * copy stays in the Space's Trash for its managers.
 */
export function mayTrashAsset(store: RequestContext['store'], asset: AssetRecord, caller: CallerContext): boolean {
  const rel = assetRelation(store, asset, caller);
  if (caller.role === 'guest' && rel.owner && asset.spaceId !== null) return rel.viewer;
  return rel.owner || (rel.space !== undefined && rel.spaceRel?.manager === true);
}

function invalidAssetId(requestId: string): Response {
  return errorResponse('invalid_request', requestId, {
    errors: [fieldError('/assetId', 'invalid', 'Use a valid UUID.')],
  });
}

/**
 * Permanently deletes one trashed asset and everything that hangs on it: its file versions, grants,
 * stars, share links and their uses. The blobs themselves stay in the chat blob store, as the
 * server's blob rows stay until the reclaim job runs; with the versions gone they no longer count.
 */
function purgeOne(
  ctx: RequestContext,
  caller: CallerContext,
  asset: AssetRecord,
  reason: 'manual' | 'empty_trash',
  emptyTrashCallId?: string
): void {
  const ws = ctx.store.workspace;
  const before = ctx.store.workspaceFiles.storageFigures(ctx.store, asset.orgId);
  ctx.store.workspaceFiles.history.drop(asset.id);
  ctx.store.workspaceFiles.imagesByAsset.delete(asset.id);
  ws.grants = ws.grants.filter((g) => !(g.orgId === asset.orgId && g.assetId === asset.id));
  for (const key of [...ws.stars]) {
    if (key.split('\u0000')[2] === asset.id) ws.stars.delete(key);
  }
  const linkIds = new Set(ws.shareLinks.filter((l) => l.orgId === asset.orgId && l.assetId === asset.id).map((l) => l.id));
  ws.shareLinks = ws.shareLinks.filter((l) => !linkIds.has(l.id));
  ws.shareLinkUses = ws.shareLinkUses.filter((u) => !linkIds.has(u.linkId));
  ctx.store.docComments.dropAsset(asset.id);
  ctx.store.docVersions.dropAsset(asset.id);
  const workState = ctx.store.work.get(asset.orgId);
  if (workState) {
    const contextDocs = getResourceExtras(workState).contextDocs;
    for (const [docId, doc] of contextDocs) {
      if (doc.assetId === asset.id) contextDocs.delete(docId);
    }
  }
  ws.assets.delete(asset.id);
  const after = ctx.store.workspaceFiles.storageFigures(ctx.store, asset.orgId);
  ctx.store.audit(caller.orgId, 'workspace.asset_purged', 'asset', asset.id, {
    assetId: asset.id,
    kind: asset.kind,
    reason,
    // As the server counts it (assets/purge.rs): the counted active+trash bytes the purge drops.
    freedBytes: before.activeBytes + before.trashBytes - (after.activeBytes + after.trashBytes),
    // As the server stamps it (assets/purge.rs): one call id per Empty Trash call.
    ...(emptyTrashCallId !== undefined ? { emptyTrashCallId } : {}),
  });
}

/** The caller's restorable Trash, newest `trashedAt` first: their own assets, plus any in a Space they manage. */
function trashCandidates(ctx: RequestContext, caller: CallerContext): AssetRecord[] {
  return [...ctx.store.workspace.assets.values()]
    .filter((a) => a.orgId === caller.orgId && a.trashedAt !== null && mayTrashAsset(ctx.store, a, caller))
    .sort((a, b) => (a.trashedAt !== b.trashedAt ? (a.trashedAt as string) < (b.trashedAt as string) ? 1 : -1 : a.id < b.id ? 1 : -1));
}

// crates/achilles-workspace/src/assets/trash.rs trash_asset: a viewer first (404 unseen), then the
// live lock (409 asset_trashed), then owner-or-Space-manager (403).
export function handleTrashAsset(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalidAssetId(ctx.requestId);
  const caller = auth.caller;
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (asset.trashedAt !== null) return errorResponse('asset_trashed', ctx.requestId);
  if (!mayTrashAsset(ctx.store, asset, caller)) return errorResponse('permission_denied', ctx.requestId);

  const now = Date.now();
  asset.trashedAt = new Date(now).toISOString();
  asset.purgeAt = new Date(now + THIRTY_DAYS_MS).toISOString();
  asset.updatedAt = asset.trashedAt;
  ctx.store.audit(caller.orgId, 'workspace.asset_trashed', 'asset', asset.id, {
    assetId: asset.id,
    spaceId: asset.spaceId,
  });
  publishAssetTrashed(ctx.store, asset);
  return jsonResponse(toAssetResponse(ctx.store, asset, caller, { detail: true }), 200, ctx.requestId);
}

// crates/achilles-workspace/src/assets/trash.rs restore_asset: a viewer first (404 unseen), then
// not-trashed is 409 conflict, then owner-or-Space-manager (403). A Space that no longer exists
// leaves the asset to its owner's My Drive.
export function handleRestoreAsset(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalidAssetId(ctx.requestId);
  const caller = auth.caller;
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (asset.trashedAt === null) {
    return errorResponse('conflict', ctx.requestId, { message: 'This asset is not in Trash.' });
  }
  if (!mayTrashAsset(ctx.store, asset, caller)) return errorResponse('permission_denied', ctx.requestId);
  // A closed kind stays in Trash: refused after who may restore it is judged, before it moves.
  if (isClosedKind(asset.kind)) {
    return errorResponse('conflict', ctx.requestId, { message: 'This type of file cannot be restored.' });
  }

  const fellBack = asset.spaceId !== null && spaceOf(ctx.store, caller.orgId, asset.spaceId) === undefined;
  // A guest's asset never relocates to My Drive when its Space is gone.
  if (fellBack && caller.role === 'guest') return errorResponse('permission_denied', ctx.requestId);
  const fromSpaceId = asset.spaceId;
  if (fellBack) asset.spaceId = null;
  asset.trashedAt = null;
  asset.purgeAt = null;
  asset.updatedAt = ctx.store.nowIso();
  ctx.store.audit(caller.orgId, 'workspace.asset_restored', 'asset', asset.id, {
    assetId: asset.id,
    spaceId: fromSpaceId,
    fellBackToMyDrive: fellBack,
  });
  return jsonResponse(toAssetResponse(ctx.store, asset, caller, { detail: true }), 200, ctx.requestId);
}

// crates/achilles-workspace/src/assets/purge.rs purge_asset: a viewer first (404 unseen), then
// owner-or-Space-manager (403), then a live asset is 409 conflict.
export function handlePurgeAsset(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalidAssetId(ctx.requestId);
  const caller = auth.caller;
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (!mayTrashAsset(ctx.store, asset, caller)) return errorResponse('permission_denied', ctx.requestId);
  if (asset.trashedAt === null) {
    return errorResponse('conflict', ctx.requestId, { message: 'This asset is not in Trash.' });
  }
  purgeOne(ctx, caller, asset, 'manual');
  return noContentResponse(ctx.requestId);
}

// crates/achilles-workspace/src/assets/purge.rs empty_trash: at most 500 purge attempts over the
// caller's Trash set. The demo has no legal holds, so nothing is skipped or fails.
export function handleEmptyTrash(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const caller = auth.caller;
  const query = parseRawQuery(ctx.rawQuery);
  let after = null;
  if (query.values.has('cursor')) {
    after = decodeWorkspaceCursor(query.values.get('cursor') ?? '', EMPTY_TRASH_SCOPE);
    if (after === null) return errorResponse('invalid_request', ctx.requestId, { errors: [fieldError('/cursor', 'invalid', 'Cursor is invalid.')] });
  }
  // The walk resumes after the last row the previous call examined, newest trashedAt first.
  const candidates = trashCandidates(ctx, caller).filter(
    (a) => after === null || (a.trashedAt as string) < after.k[0] || (a.trashedAt === after.k[0] && a.id < after.id)
  );
  const batch = candidates.slice(0, EMPTY_TRASH_LIMIT);
  const emptyTrashCallId = randomUuid();
  for (const asset of batch) purgeOne(ctx, caller, asset, 'empty_trash', emptyTrashCallId);
  const hasMore = candidates.length > batch.length;
  const last = batch[batch.length - 1];
  const outcome = { purgedCount: batch.length, skippedHeldCount: 0, skippedRefusedCount: 0, failedCount: 0, hasMore };
  ctx.store.audit(caller.orgId, 'workspace.trash_emptied', 'workspace_trash', caller.orgId, {
    ...outcome,
    emptyTrashCallId,
  });
  const nextCursor = hasMore && last ? encodeWorkspaceCursor(EMPTY_TRASH_SCOPE, { k: [last.trashedAt as string], id: last.id }) : null;
  return jsonResponse({ ...outcome, nextCursor }, 200, ctx.requestId);
}

// crates/achilles-workspace/src/storage/read.rs get_storage: guests are refused; the limit is the
// org's configured quota, clamped to the largest exact JSON integer.
export function handleGetWorkspaceStorage(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const caller = auth.caller;
  if (caller.role === 'guest') return errorResponse('permission_denied', ctx.requestId);
  const figures = ctx.store.workspaceFiles.storageFigures(ctx.store, caller.orgId);
  return jsonResponse(
    {
      usedBytes: ctx.store.workspaceFiles.usedBytes(ctx.store, caller.orgId),
      activeBytes: figures.activeBytes,
      trashBytes: figures.trashBytes,
      limitBytes: Math.min(ctx.store.workspaceFiles.quotaFor(caller.orgId), MAX_EXACT_JSON_INTEGER),
    },
    200,
    ctx.requestId,
    { 'Cache-Control': 'no-store' },
  );
}
