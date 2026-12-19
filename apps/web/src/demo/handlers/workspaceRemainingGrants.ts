import type { components } from '../../api/schema.gen';
import {
  errorResponse,
  fieldError,
  type FieldError,
  jsonResponse,
  parseRawQuery,
  parseUuid,
} from '../http';
import { assetAccess, spaceOf, spaceRelation } from '../workspaceAccess';
import {
  decodeWorkspaceCursor,
  encodeWorkspaceCursor,
  keysetPage,
  listScope,
  parseWorkspaceLimit,
  type KeyedRow,
} from '../workspaceLists';
import type { AssetGrantRecord } from '../workspaceStore';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';

type RemainingDirectGrantResponse = components['schemas']['RemainingDirectGrantResponse'];

/** Grants one remove-all call examines at most, as the server's batch. */
const REMOVE_ALL_BATCH = 200;

/** The one time budget of a remove-all call in milliseconds, as the server's. */
const REMOVE_ALL_BUDGET_MS = 10_000;

function invalid(requestId: string, errors: FieldError[]): Response {
  return errorResponse('invalid_request', requestId, { errors });
}

/**
 * The member-management gate both operations share, as the server answers it: a Space of
 * another org (or none) is 404, a viewer who cannot manage is 403, anyone else is 404.
 * Returns the refusal response, or null when the caller manages the Space.
 */
function managerRefusal(ctx: RequestContext, caller: CallerContext, spaceId: string): Response | null {
  const space = spaceOf(ctx.store, caller.orgId, spaceId);
  if (!space) return errorResponse('not_found', ctx.requestId);
  const rel = spaceRelation(ctx.store, space, caller);
  if (rel.manager) return null;
  return errorResponse(rel.viewer ? 'permission_denied' : 'not_found', ctx.requestId);
}

/** One scanned grant with its asset, in the server's (title, asset, grant) order. */
interface Scanned {
  grant: AssetGrantRecord;
  assetTitle: string;
  assetId: string;
}

function scan(ctx: RequestContext, caller: CallerContext, spaceId: string, userId: string): Scanned[] {
  const rows: Scanned[] = [];
  for (const grant of ctx.store.workspace.grants) {
    if (grant.orgId !== caller.orgId) continue;
    if (grant.subjectId !== userId) continue;
    if (grant.subjectType !== 'user' && grant.subjectType !== 'guest') continue;
    const asset = ctx.store.workspace.assets.get(grant.assetId);
    if (!asset || asset.spaceId !== spaceId || asset.trashedAt !== null) continue;
    rows.push({ grant, assetTitle: asset.title, assetId: asset.id });
  }
  return rows;
}

/** Whether the caller may remove this grant today: canShare, or their own user grant. */
function mayRemove(ctx: RequestContext, caller: CallerContext, scanned: Scanned): boolean {
  if (scanned.grant.subjectType === 'user' && scanned.grant.subjectId === caller.userId) return true;
  const asset = ctx.store.workspace.assets.get(scanned.assetId);
  return asset !== undefined && assetAccess(ctx.store, asset, caller).canShare;
}

function keyed(scanned: Scanned[]): KeyedRow<Scanned>[] {
  return scanned.map((row) => ({ id: row.grant.id, k: [row.assetTitle, row.assetId], item: row }));
}

function scopeFor(spaceId: string, userId: string): string {
  return listScope({ list: 'remaining_grants', spaceId, userId });
}

function describe(scanned: Scanned): RemainingDirectGrantResponse {
  return {
    grantId: scanned.grant.id,
    assetId: scanned.assetId,
    assetTitle: scanned.assetTitle,
    role: scanned.grant.role,
    grantedBy: scanned.grant.grantedBy,
    createdAt: scanned.grant.createdAt,
  };
}

export function handleListRemainingDirectGrants(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const spaceId = parseUuid(ctx.params.spaceId ?? '');
  if (!spaceId) return invalid(ctx.requestId, [fieldError('/spaceId', 'invalid', 'Use a valid UUID.')]);
  const userId = parseUuid(ctx.params.userId ?? '');
  if (!userId) return invalid(ctx.requestId, [fieldError('/userId', 'invalid', 'Use a valid UUID.')]);

  const caller = auth.caller;
  const refused = managerRefusal(ctx, caller, spaceId);
  if (refused) return refused;

  const query = parseRawQuery(ctx.rawQuery);
  const limit = parseWorkspaceLimit(query.values.get('limit'));
  if (!limit.ok) return invalid(ctx.requestId, [limit.error]);
  const scope = scopeFor(spaceId, userId);
  let after = null;
  if (query.values.has('cursor')) {
    after = decodeWorkspaceCursor(query.values.get('cursor') ?? '', scope);
    if (after === null) return invalid(ctx.requestId, [fieldError('/cursor', 'invalid', 'Cursor is invalid.')]);
  }
  const page = keysetPage(keyed(scan(ctx, caller, spaceId, userId)), false, after, limit.limit);
  const data = page.data.filter((row) => mayRemove(ctx, caller, row)).map(describe);
  const nextCursor = page.hasMore && page.last ? encodeWorkspaceCursor(scope, page.last) : null;
  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}

export function handleRemoveAllRemainingDirectGrants(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const spaceId = parseUuid(ctx.params.spaceId ?? '');
  if (!spaceId) return invalid(ctx.requestId, [fieldError('/spaceId', 'invalid', 'Use a valid UUID.')]);
  const userId = parseUuid(ctx.params.userId ?? '');
  if (!userId) return invalid(ctx.requestId, [fieldError('/userId', 'invalid', 'Use a valid UUID.')]);

  const caller = auth.caller;
  const refused = managerRefusal(ctx, caller, spaceId);
  if (refused) return refused;

  const query = parseRawQuery(ctx.rawQuery);
  const scope = scopeFor(spaceId, userId);
  let after = null;
  if (query.values.has('cursor')) {
    after = decodeWorkspaceCursor(query.values.get('cursor') ?? '', scope);
    if (after === null) return invalid(ctx.requestId, [fieldError('/cursor', 'invalid', 'Cursor is invalid.')]);
  }
  const keyedRows = keyed(scan(ctx, caller, spaceId, userId));
  const page = keysetPage(keyedRows, false, after, REMOVE_ALL_BATCH);
  const deadline = Date.now() + REMOVE_ALL_BUDGET_MS;
  let removedCount = 0;
  let lastCompleted: Scanned | null = null;
  let stoppedEarly = false;
  for (const row of page.data) {
    if (Date.now() >= deadline) {
      stoppedEarly = true;
      break;
    }
    lastCompleted = row;
    const asset = ctx.store.workspace.assets.get(row.assetId);
    if (!asset || asset.spaceId !== spaceId || asset.trashedAt !== null) continue;
    if (!mayRemove(ctx, caller, row)) continue;
    if (!ctx.store.workspace.grants.includes(row.grant)) continue;
    ctx.store.workspace.grants = ctx.store.workspace.grants.filter((g) => g !== row.grant);
    ctx.store.audit(caller.orgId, 'workspace.asset_unshared', 'asset', row.assetId, {
      grantId: row.grant.id,
      subjectType: row.grant.subjectType,
      subjectId: row.grant.subjectId,
      role: row.grant.role,
    });
    removedCount += 1;
  }
  const continueFrom =
    (lastCompleted ? keyedRows.find((row) => row.item === lastCompleted) : undefined) ?? page.last;
  const nextCursor =
    (page.hasMore || stoppedEarly) && continueFrom ? encodeWorkspaceCursor(scope, continueFrom) : null;
  return jsonResponse({ removedCount, nextCursor }, 200, ctx.requestId);
}
