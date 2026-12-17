import { errorResponse, fieldError, noContentResponse, parseUuid } from '../http';
import { canViewAsset } from '../workspaceAccess';
import { starKey } from '../workspaceStore';
import { type RequestContext, resolveCaller } from './auth';

/** PUT /assets/:id/star: idempotent, and refused for a trashed asset (409 asset_trashed). */
export function handleStarAsset(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return errorResponse('invalid_request', ctx.requestId, { errors: [fieldError('/assetId', 'invalid', 'Use a valid UUID.')] });
  const asset = ctx.store.workspace.assets.get(assetId);
  if (!asset || !canViewAsset(ctx.store, asset, auth.caller)) return errorResponse('not_found', ctx.requestId);
  if (asset.trashedAt !== null) return errorResponse('asset_trashed', ctx.requestId);
  ctx.store.workspace.stars.add(starKey(auth.caller.orgId, auth.caller.userId, asset.id));
  return noContentResponse(ctx.requestId);
}

/** DELETE /assets/:id/star: allowed on a trashed asset, so a star can always be removed. */
export function handleUnstarAsset(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return errorResponse('invalid_request', ctx.requestId, { errors: [fieldError('/assetId', 'invalid', 'Use a valid UUID.')] });
  const asset = ctx.store.workspace.assets.get(assetId);
  if (!asset || !canViewAsset(ctx.store, asset, auth.caller)) return errorResponse('not_found', ctx.requestId);
  const key = starKey(auth.caller.orgId, auth.caller.userId, asset.id);
  if (!ctx.store.workspace.stars.has(key)) return errorResponse('not_found', ctx.requestId);
  ctx.store.workspace.stars.delete(key);
  return noContentResponse(ctx.requestId);
}
