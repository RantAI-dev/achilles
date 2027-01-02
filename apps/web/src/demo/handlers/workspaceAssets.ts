import type { components } from '../../api/schema.gen';
import { isClosedKind } from '../../lib/closedKinds';
import { randomUuid } from '../../lib/randomUuid';
import { publishAssetMovedFrom } from '../accessRevokedEvents';
import {
  charLength,
  collectUnknownFields,
  errorResponse,
  fieldError,
  type FieldError,
  hasControlChars,
  jsonResponse,
  parseRawQuery,
  parseUuid,
  trimWhitespace,
} from '../http';
import { computeMembershipStatus } from '../store';
import {
  assetAccess,
  assetRelation,
  canViewAsset,
  canViewSpace,
  isOrgAdmin,
  spaceOf,
  spaceRelation,
  toAssetResponse,
  viewedAsset,
} from '../workspaceAccess';
import { NEW_VERSION_FACTS } from '../fileVersionsStore';
import { directGrantRole } from '../workspaceGrantAccess';
import { decodeWorkspaceCursor, encodeWorkspaceCursor, keysetPage, listScope, parseWorkspaceLimit, type KeyedRow } from '../workspaceLists';
import { starKey, type AssetRecord } from '../workspaceStore';
import { readWorkspaceBody } from '../workspaceBody';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { orgSpace, viewedSpace } from './workspaceSpaces';

type AssetResponse = components['schemas']['AssetResponse'];

const VIEWS = ['my_drive', 'shared_with_me', 'starred', 'space', 'trash'];
const KINDS = ['file', 'doc', 'sheet', 'slide', 'form', 'base'];
const CREATE_KINDS = ['doc', 'sheet', 'slide', 'form', 'base'];
// The kinds the server's two duplicate hooks copy; a form or a base has no copy hook yet.
const DUPLICABLE_KINDS = ['doc', 'sheet', 'slide', 'file'];
const SORT_KEYS = ['updatedAt', 'title', 'owner', 'kind', 'space'];
const DEFAULT_SORT = '-updatedAt';
const CREATE_KEYS = new Set(['kind', 'spaceId', 'title']);
const RENAME_KEYS = new Set(['title']);
const DUPLICATE_KEYS = new Set(['title']);
const MOVE_KEYS = new Set(['spaceId']);
const AI_EXCLUSION_KEYS = new Set(['aiExcluded']);

function invalid(requestId: string, errors: FieldError[]): Response {
  return errorResponse('invalid_request', requestId, { errors });
}

function trashed(requestId: string): Response {
  return errorResponse('asset_trashed', requestId);
}

/** The server's asset-create guard: a new or duplicated non-file asset in a full org is refused. */
export function storageFull(ctx: RequestContext, orgId: string): boolean {
  return !ctx.store.workspaceFiles.admitsAssetAfterPrune(ctx.store, orgId);
}

/** A title is 1 to 255 characters after trimming, with no control characters. */
export function validTitle(raw: string): string | null {
  const title = trimWhitespace(raw);
  return charLength(title) >= 1 && charLength(title) <= 255 && !hasControlChars(title) ? title : null;
}

function titleError(raw: string): FieldError | null {
  return validTitle(raw) === null
    ? fieldError('/title', 'invalid', 'Use 1 to 255 characters, with no control characters.')
    : null;
}

/** A fresh live asset record owned by the caller: what create stores, and what a duplicate copies into. */
export function newAsset(ctx: RequestContext, caller: CallerContext, kind: string, title: string, spaceId: string | null): AssetRecord {
  const now = ctx.store.nowIso();
  return {
    id: randomUuid(),
    orgId: caller.orgId,
    kind,
    title,
    ownerId: caller.userId,
    spaceId,
    trashedAt: null,
    purgeAt: null,
    createdAt: now,
    updatedAt: now,
    aiExcluded: false,
  };
}

function sortKeys(ctx: RequestContext, sort: string, asset: AssetRecord, caller: CallerContext): string[] {
  const base = sort.replace(/^-/, '');
  if (base === 'updatedAt') return [asset.updatedAt];
  if (base === 'title') return [asset.title];
  if (base === 'owner') return [ctx.store.users.get(asset.ownerId)?.displayName ?? ''];
  if (base === 'kind') return [asset.kind, asset.title];
  const space = spaceOf(ctx.store, caller.orgId, asset.spaceId);
  return [space && canViewSpace(ctx.store, space.id, caller) ? space.name : ''];
}

export function handleListAssets(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const caller = auth.caller;
  const query = parseRawQuery(ctx.rawQuery);
  const get = (key: string) => query.values.get(key);
  const errors: FieldError[] = [];

  const view = get('view');
  if (view === undefined || !VIEWS.includes(view)) errors.push(fieldError('/view', 'invalid', 'Use my_drive, shared_with_me, starred, space or trash.'));
  const spaceId = get('spaceId');
  if (spaceId !== undefined && parseUuid(spaceId) === null) errors.push(fieldError('/spaceId', 'invalid', 'Use a valid UUID.'));
  const q = get('q');
  if (q !== undefined && (charLength(q) > 200 || hasControlChars(q))) {
    errors.push(fieldError('/q', 'invalid', 'Use at most 200 characters, with no control characters.'));
  }
  const kind = get('kind');
  // An empty kind is no filter, and each comma-separated part is trimmed, as the server's parse_list_query does.
  const kinds = kind === undefined || kind === '' ? null : kind.split(',').map((part) => part.trim());
  if (kinds !== null && kinds.some((k) => !KINDS.includes(k))) errors.push(fieldError('/kind', 'invalid', 'Use listed kinds only.'));
  const ownerId = get('ownerId');
  if (ownerId !== undefined && parseUuid(ownerId) === null) errors.push(fieldError('/ownerId', 'invalid', 'Use a valid UUID.'));
  const sort = get('sort') ?? DEFAULT_SORT;
  if (!SORT_KEYS.includes(sort.replace(/^-/, ''))) errors.push(fieldError('/sort', 'invalid', 'Use updatedAt, title, owner, kind or space, optionally with a leading -.'));
  const limit = parseWorkspaceLimit(get('limit'));
  if (!limit.ok) errors.push(limit.error);

  // The cursor binds the kinds sorted and without repeats, as the server's canonical filter does.
  // Trash always reads newest trashedAt first, whatever sort was asked for, so its cursor binds that sort.
  const kindScope = kinds === null ? null : [...new Set(kinds)].sort().join(',');
  const effectiveSort = view === 'trash' ? '-trashedAt' : sort;
  const scope = listScope({ view: view ?? null, spaceId: spaceId ?? null, q: q ?? null, kind: kindScope, ownerId: ownerId ?? null, sort: effectiveSort });
  let after = null;
  if (query.values.has('cursor')) {
    after = decodeWorkspaceCursor(get('cursor') ?? '', scope);
    if (after === null) errors.push(fieldError('/cursor', 'invalid', 'Cursor is invalid.'));
  }
  if (errors.length > 0 || !limit.ok || view === undefined) return invalid(ctx.requestId, errors);

  // The Space pointer is judged before the view's rules: a My Drive list never names one.
  if (view === 'my_drive' && spaceId !== undefined) return invalid(ctx.requestId, [fieldError('/spaceId', 'invalid', 'My Drive has no Space.')]);
  if (view === 'space' && spaceId === undefined) return invalid(ctx.requestId, [fieldError('/spaceId', 'invalid', 'A Space view names a spaceId.')]);
  if (spaceId !== undefined && !viewedSpace(ctx, caller, spaceId)) return errorResponse('not_found', ctx.requestId);

  const rows: KeyedRow<AssetResponse>[] = [];
  for (const asset of ctx.store.workspace.assets.values()) {
    if (asset.orgId !== caller.orgId) continue;
    if (view === 'trash') {
      // Only what the caller may restore: their own assets, plus any in a Space they manage.
      // A guest's own Space asset lists only with viewer standing (Space viewer or a grant).
      if (asset.trashedAt === null) continue;
      const rel = assetRelation(ctx.store, asset, caller);
      if (!rel.owner && rel.spaceRel?.manager !== true) continue;
      if (caller.role === 'guest' && rel.owner && asset.spaceId !== null && !rel.viewer) continue;
    } else {
      if (asset.trashedAt !== null) continue;
      if (view === 'my_drive' && !(asset.ownerId === caller.userId && asset.spaceId === null)) continue;
      if (view === 'space' && asset.spaceId !== spaceId) continue;
      // Shared with me is a direct grant on someone else's asset (the server's GRANT_EXISTS);
      // the viewable gate below then admits starred grants as well.
      if (view === 'shared_with_me' && !(asset.ownerId !== caller.userId && directGrantRole(ctx.store, caller.orgId, asset.id, caller) !== undefined)) continue;
      if (view === 'starred' && !ctx.store.workspace.stars.has(starKey(caller.orgId, caller.userId, asset.id))) continue;
      if (view !== 'my_drive' && !canViewAsset(ctx.store, asset, caller)) continue;
    }
    if (spaceId !== undefined && asset.spaceId !== spaceId) continue;
    if (q !== undefined && !asset.title.toLowerCase().includes(q.toLowerCase())) continue;
    if (kinds !== null && !kinds.includes(asset.kind)) continue;
    if (ownerId !== undefined && asset.ownerId !== ownerId) continue;
    rows.push({
      id: asset.id,
      k: view === 'trash' ? [asset.trashedAt ?? ''] : sortKeys(ctx, sort, asset, caller),
      item: toAssetResponse(ctx.store, asset, caller),
    });
  }
  const page = keysetPage(rows, view === 'trash' ? true : sort.startsWith('-'), after, limit.limit);
  const nextCursor = page.hasMore && page.last ? encodeWorkspaceCursor(scope, page.last) : null;
  return jsonResponse({ data: page.data, nextCursor }, 200, ctx.requestId);
}

export async function handleCreateAsset(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;
  const errors = collectUnknownFields(obj, CREATE_KEYS);
  if (obj.kind === undefined || obj.kind === null || typeof obj.kind !== 'string' || !CREATE_KINDS.includes(obj.kind)) {
    errors.push(fieldError('/kind', 'invalid', 'Use form or base.'));
  }
  if (obj.spaceId !== undefined && obj.spaceId !== null && (typeof obj.spaceId !== 'string' || parseUuid(obj.spaceId) === null)) {
    errors.push(fieldError('/spaceId', 'invalid', 'Use a valid UUID.'));
  }
  if (errors.length > 0) return invalid(ctx.requestId, errors);

  const caller = auth.caller;
  const spaceId = typeof obj.spaceId === 'string' ? obj.spaceId : null;
  // The Space answers before the kind is refused: unseen is 404, view-only is 403.
  if (spaceId !== null) {
    const seen = viewedSpace(ctx, caller, spaceId);
    if (!seen) return errorResponse('not_found', ctx.requestId);
    if (!seen.rel.editor) return errorResponse('permission_denied', ctx.requestId);
  }
  // A closed kind is refused on /kind before the title is judged and before the quota guard.
  if (isClosedKind(obj.kind as string)) {
    return invalid(ctx.requestId, [fieldError('/kind', 'invalid', 'Use form or base.')]);
  }
  const title = typeof obj.title === 'string' ? obj.title : '';
  const titleProblem = titleError(title);
  if (titleProblem) return invalid(ctx.requestId, [titleProblem]);
  if (storageFull(ctx, caller.orgId)) return errorResponse('workspace_storage_limit_reached', ctx.requestId);
  const asset = newAsset(ctx, caller, obj.kind as string, trimWhitespace(title), spaceId);
  ctx.store.workspace.assets.set(asset.id, asset);
  ctx.store.audit(caller.orgId, 'workspace.asset_created', 'asset', asset.id);
  return jsonResponse(toAssetResponse(ctx.store, asset, caller), 201, ctx.requestId);
}

export function handleGetAsset(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  const asset = viewedAsset(ctx.store, auth.caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  return jsonResponse(toAssetResponse(ctx.store, asset, auth.caller, { detail: true }), 200, ctx.requestId);
}

/** The JSON object of a write whose fields are all optional strings: a null field is a 400 that names it. */
function patchFieldErrors(obj: Record<string, unknown>, allowed: Set<string>, field: string): FieldError[] {
  const errors = collectUnknownFields(obj, allowed);
  if (field in obj && obj[field] === null) errors.push(fieldError(`/${field}`, 'invalid', 'This field must not be null.'));
  else if (field in obj && typeof obj[field] !== 'string') errors.push(fieldError(`/${field}`, 'invalid_type', `${field} must be a string.`));
  return errors;
}

export async function handleRenameAsset(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;
  const shape = patchFieldErrors(obj, RENAME_KEYS, 'title');
  if (shape.length > 0) return invalid(ctx.requestId, shape);

  const caller = auth.caller;
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (!assetAccess(ctx.store, asset, caller).canRename) return errorResponse('permission_denied', ctx.requestId);
  const title = typeof obj.title === 'string' ? obj.title : '';
  const problem = titleError(title);
  if (problem) return invalid(ctx.requestId, [problem]);
  if (asset.trashedAt !== null) return trashed(ctx.requestId);

  asset.title = trimWhitespace(title);
  asset.updatedAt = ctx.store.nowIso();
  ctx.store.audit(caller.orgId, 'workspace.asset_renamed', 'asset', asset.id);
  return jsonResponse(toAssetResponse(ctx.store, asset, caller), 200, ctx.requestId);
}

export async function handleDuplicateAsset(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;
  // The server reads a null title as no title and copies, so only a non-string non-null title fails here.
  const shape = collectUnknownFields(obj, DUPLICATE_KEYS);
  if ('title' in obj && obj.title !== null && typeof obj.title !== 'string') {
    shape.push(fieldError('/title', 'invalid_type', 'title must be a string.'));
  }
  if (shape.length > 0) return invalid(ctx.requestId, shape);

  const caller = auth.caller;
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (asset.trashedAt !== null) return trashed(ctx.requestId);
  if (!assetAccess(ctx.store, asset, caller).canDuplicate) return errorResponse('permission_denied', ctx.requestId);
  // A closed kind is refused here, after who may copy it is judged and before the title and quota.
  if (isClosedKind(asset.kind)) {
    return errorResponse('conflict', ctx.requestId, { message: 'This type of file cannot be copied.' });
  }
  let title: string;
  if (typeof obj.title === 'string') {
    const problem = titleError(obj.title);
    if (problem) return invalid(ctx.requestId, [problem]);
    title = trimWhitespace(obj.title);
  } else {
    // Rust's chars().take(255): count code points, as charLength does, never UTF-16 units.
    title = [...`Copy of ${asset.title}`].slice(0, 255).join('');
  }
  // The server's create guard runs inside create_asset, before the copy-hook lookup: a duplicated
  // non-file asset in a full org is refused with the quota answer even for a kind with no hook yet.
  // A file copy writes no new bytes and is never refused here.
  if (asset.kind !== 'file' && storageFull(ctx, caller.orgId)) {
    return errorResponse('workspace_storage_limit_reached', ctx.requestId);
  }
  // The server checks the title before it looks for a copy hook, so a blank title on a form
  // or base is 400 there, not the missing-hook conflict.
  if (!DUPLICABLE_KINDS.includes(asset.kind)) {
    return errorResponse('conflict', ctx.requestId, { message: 'This type of file cannot be copied yet.' });
  }
  const seen = asset.spaceId !== null ? viewedSpace(ctx, caller, asset.spaceId) : null;
  // A guest duplicating a Space asset passed the canDuplicate gate above (viewer and
  // editor on that Space), so the copy stays in the Space and never falls back to My Drive.
  const spaceId =
    caller.role === 'guest' && asset.spaceId !== null ? asset.spaceId : seen?.rel.editor ? asset.spaceId : null;
  const copy = newAsset(ctx, caller, asset.kind, title, spaceId);
  // A copy of an AI-excluded file stays excluded: duplicating never bypasses it.
  copy.aiExcluded = asset.aiExcluded;
  ctx.store.workspace.assets.set(copy.id, copy);
  ctx.store.audit(caller.orgId, 'workspace.asset_created', 'asset', copy.id);
  // A duplicated file copy shares the current version's blobs (and its thumbnail) and none of the history.
  const sourceVersion = ctx.store.workspaceFiles.versionsByAsset.get(asset.id);
  if (sourceVersion) {
    ctx.store.workspaceFiles.versionsByAsset.set(copy.id, {
      ...sourceVersion,
      id: randomUuid(),
      assetId: copy.id,
      versionNumber: 1,
      ...NEW_VERSION_FACTS,
      uploadedBlobId: null,
      createdBy: caller.userId,
      createdAt: ctx.store.nowIso(),
    });
    // The server's duplicate hook audits the copied version like an attach does.
    ctx.store.audit(caller.orgId, 'workspace.file_version_created', 'asset', copy.id, {
      versionNumber: 1,
      blobId: sourceVersion.blobId,
      sizeBytes: ctx.store.chat.blobs.get(sourceVersion.blobId)?.sizeBytes ?? 0,
    });
  }
  ctx.store.workspaceFiles.copyImages(asset.id, copy.id);
  ctx.store.docVersions.copyState(asset.id, copy.id);
  ctx.store.audit(caller.orgId, 'workspace.asset_duplicated', 'asset', copy.id, { sourceAssetId: asset.id });
  return jsonResponse(toAssetResponse(ctx.store, copy, caller, { detail: true }), 201, ctx.requestId);
}

export async function handleMoveAsset(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;
  const shape = collectUnknownFields(obj, MOVE_KEYS);
  if (!('spaceId' in obj) || obj.spaceId === undefined) {
    shape.push(fieldError('/spaceId', 'invalid', 'spaceId is required; use null for My Drive.'));
  } else if (obj.spaceId !== null && (typeof obj.spaceId !== 'string' || parseUuid(obj.spaceId) === null)) {
    shape.push(fieldError('/spaceId', 'invalid', 'Use a valid UUID or null.'));
  }
  if (shape.length > 0) return invalid(ctx.requestId, shape);

  const caller = auth.caller;
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (asset.trashedAt !== null) return trashed(ctx.requestId);

  // The source: a guest moves only their own My Drive assets (a guest-owned Space asset
  // stays in its Space); a My Drive asset moves by its owner; a Space asset needs editor there.
  const rel = assetRelation(ctx.store, asset, caller);
  const fromOk =
    caller.role === 'guest' ? rel.owner && asset.spaceId === null : asset.spaceId === null ? rel.owner : rel.spaceRel?.editor === true;
  if (!fromOk) return errorResponse('permission_denied', ctx.requestId);

  const toSpaceId = obj.spaceId as string | null;
  if (toSpaceId === asset.spaceId) return jsonResponse(toAssetResponse(ctx.store, asset, caller), 200, ctx.requestId);

  if (toSpaceId === null) {
    if (!rel.owner) return errorResponse('permission_denied', ctx.requestId);
  } else {
    const destination = orgSpace(ctx, caller, toSpaceId);
    if (!destination || !spaceRelation(ctx.store, destination, caller).viewer) return errorResponse('not_found', ctx.requestId);
    if (!spaceRelation(ctx.store, destination, caller).editor) return errorResponse('permission_denied', ctx.requestId);
  }

  const fromSpaceId = asset.spaceId;
  asset.spaceId = toSpaceId;
  asset.updatedAt = ctx.store.nowIso();
  ctx.store.audit(caller.orgId, 'workspace.asset_moved', 'asset', asset.id, { fromSpaceId, toSpaceId });
  publishAssetMovedFrom(ctx.store, caller.orgId, asset.id, fromSpaceId);
  return jsonResponse(toAssetResponse(ctx.store, asset, caller), 200, ctx.requestId);
}

export async function handleUpdateAssetAiExclusion(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;
  const shape = collectUnknownFields(obj, AI_EXCLUSION_KEYS);
  if (typeof obj.aiExcluded !== 'boolean') {
    shape.push(fieldError('/aiExcluded', 'invalid', 'aiExcluded is required and must be true or false.'));
  }
  if (shape.length > 0) return invalid(ctx.requestId, shape);

  const caller = auth.caller;
  // No admin bypass: an asset the caller cannot view is 404, admin or not.
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (asset.trashedAt !== null) return trashed(ctx.requestId);
  if (!isOrgAdmin(caller.role) || computeMembershipStatus(caller.user, caller.membership) !== 'active') {
    return errorResponse('permission_denied', ctx.requestId);
  }
  const from = asset.aiExcluded;
  const to = obj.aiExcluded as boolean;
  if (from !== to) {
    asset.aiExcluded = to;
    asset.updatedAt = ctx.store.nowIso();
    ctx.store.audit(caller.orgId, 'workspace.asset_ai_exclusion_updated', 'asset', asset.id, { from, to });
  }
  return jsonResponse(toAssetResponse(ctx.store, asset, caller, { detail: true }), 200, ctx.requestId);
}
