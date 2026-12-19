import type { components } from '../../api/schema.gen';
import { randomUuid } from '../../lib/randomUuid';
import {
  collectUnknownFields,
  errorResponse,
  fieldError,
  type FieldError,
  generateToken,
  jsonResponse,
  noContentResponse,
  parseRawQuery,
  parseUuid,
} from '../http';
import { assetAccess, toAssetResponse, viewedAsset } from '../workspaceAccess';
import { grantCeiling, grantRoleRank, parseGrantRole } from '../workspaceGrantAccess';
import {
  decodeWorkspaceCursor,
  encodeWorkspaceCursor,
  keysetPage,
  listScope,
  parseShareLinkLimit,
  type KeyedRow,
} from '../workspaceLists';
import {
  creatorStanding,
  hashShareLinkToken,
  isShareLinkExpired,
  liveShareLinkCount,
  LIVE_LINKS_FULL_MESSAGE,
  MAX_LIVE_SHARE_LINKS,
  parseLinkAudience,
  publishShareLinkRevoked,
  recordShareLinkUse,
  SHARE_LINK_REVOKED_MESSAGE,
  shareLinkByTokenHash,
  shareLinkStatus,
  standingQualifies,
  validLinkExpiryMs,
  type CreatorStanding,
} from '../workspaceShareLinkAccess';
import type { AssetRecord, ShareLinkRecord } from '../workspaceStore';
import type { DemoStore } from '../store';
import { readWorkspaceBody } from '../workspaceBody';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';

type ShareLinkResponse = components['schemas']['ShareLinkResponse'];
type CreatedShareLinkResponse = components['schemas']['CreatedShareLinkResponse'];
type OpenedShareLinkResponse = components['schemas']['OpenedShareLinkResponse'];

const CREATE_KEYS = new Set(['role', 'audience', 'expiresAt']);
const PATCH_KEYS = new Set(['role', 'expiresAt']);
const OPEN_KEYS = new Set(['token', 'linkId']);

function invalid(requestId: string, errors: FieldError[]): Response {
  return errorResponse('invalid_request', requestId, { errors });
}

function roleError(): FieldError {
  return fieldError('/role', 'invalid', 'Role must be viewer, commenter or editor.');
}

function expiryError(): FieldError {
  return fieldError(
    '/expiresAt',
    'invalid',
    'Expiry must be an RFC 3339 time with an offset, in the future and at most 365 days ahead.',
  );
}

/** The shape errors of a body field that must be a string when present and not null. */
export function stringTypeErrors(obj: Record<string, unknown>, fields: string[]): FieldError[] {
  const errors: FieldError[] = [];
  for (const field of fields) {
    if (field in obj && obj[field] !== null && obj[field] !== undefined && typeof obj[field] !== 'string') {
      errors.push(fieldError(`/${field}`, 'invalid_type', `${field} must be a string.`));
    }
  }
  return errors;
}

export function stringField(obj: Record<string, unknown>, field: string): string | undefined {
  const value = obj[field];
  return typeof value === 'string' ? value : undefined;
}

/** One stored link as the API returns it, its status computed now. The token is never here. */
function describeLink(
  store: DemoStore,
  asset: AssetRecord,
  link: ShareLinkRecord,
  nowMs: number,
  cache?: Map<string, CreatorStanding | null>,
): ShareLinkResponse {
  return {
    id: link.id,
    role: link.role,
    audience: link.audience,
    expiresAt: link.expiresAt,
    status: shareLinkStatus(store, asset, link, nowMs, cache),
    createdBy: link.createdBy,
    createdAt: link.createdAt,
  };
}

function findLink(store: DemoStore, orgId: string, assetId: string, linkId: string): ShareLinkRecord | undefined {
  return store.workspace.shareLinks.find(
    (link) => link.orgId === orgId && link.assetId === assetId && link.id === linkId,
  );
}

export function handleListShareLinks(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  const query = parseRawQuery(ctx.rawQuery);
  const limit = parseShareLinkLimit(query.values.get('limit'));
  if (!limit.ok) return invalid(ctx.requestId, [limit.error]);

  const caller = auth.caller;
  // The server's order: guest first, then viewable, then canShare; the cursor is read last.
  if (caller.role === 'guest') return errorResponse('permission_denied', ctx.requestId);
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (grantCeiling(assetAccess(ctx.store, asset, caller)) === null) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const scope = listScope({ list: 'asset_share_links' });
  let after = null;
  if (query.values.has('cursor')) {
    after = decodeWorkspaceCursor(query.values.get('cursor') ?? '', scope);
    if (after === null) return invalid(ctx.requestId, [fieldError('/cursor', 'invalid', 'Cursor is invalid.')]);
  }
  const nowMs = Date.now();
  const standings = new Map<string, CreatorStanding | null>();
  const rows: KeyedRow<ShareLinkResponse>[] = ctx.store.workspace.shareLinks
    .filter((link) => link.orgId === caller.orgId && link.assetId === assetId)
    .map((link) => ({
      id: link.id,
      k: [String(link.seq).padStart(16, '0')],
      item: describeLink(ctx.store, asset, link, nowMs, standings),
    }));
  const page = keysetPage(rows, true, after, limit.limit);
  const nextCursor = page.hasMore && page.last ? encodeWorkspaceCursor(scope, page.last) : null;
  return jsonResponse({ data: page.data, nextCursor }, 200, ctx.requestId);
}

export async function handleCreateShareLink(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;
  const shape = [
    ...collectUnknownFields(obj, CREATE_KEYS),
    ...stringTypeErrors(obj, ['role', 'audience', 'expiresAt']),
  ];
  if (shape.length > 0) return invalid(ctx.requestId, shape);

  // The body fields are read before any caller check, as the server's HTTP layer does.
  const rawRole = stringField(obj, 'role');
  const role = rawRole === undefined ? undefined : parseGrantRole(rawRole);
  if (role === undefined) return invalid(ctx.requestId, [roleError()]);
  const rawAudience = stringField(obj, 'audience');
  const audience = rawAudience === undefined ? 'members' : parseLinkAudience(rawAudience);
  if (audience === undefined) {
    return invalid(ctx.requestId, [
      fieldError('/audience', 'invalid', 'Audience must be members or members_and_guests.'),
    ]);
  }
  const rawExpiresAt = stringField(obj, 'expiresAt');

  const caller = auth.caller;
  if (caller.role === 'guest') return errorResponse('permission_denied', ctx.requestId);
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (asset.trashedAt !== null) return errorResponse('asset_trashed', ctx.requestId);
  const ceiling = grantCeiling(assetAccess(ctx.store, asset, caller));
  if (ceiling === null) return errorResponse('permission_denied', ctx.requestId);
  if (grantRoleRank(role) > grantRoleRank(ceiling)) return errorResponse('permission_denied', ctx.requestId);

  const nowMs = Date.now();
  let expiresAt: string | null = null;
  if (rawExpiresAt !== undefined) {
    const expiryMs = validLinkExpiryMs(rawExpiresAt, nowMs);
    if (expiryMs === null) return invalid(ctx.requestId, [expiryError()]);
    expiresAt = new Date(expiryMs).toISOString();
  }
  if (liveShareLinkCount(ctx.store, caller.orgId, assetId, nowMs) >= MAX_LIVE_SHARE_LINKS) {
    return errorResponse('conflict', ctx.requestId, { message: LIVE_LINKS_FULL_MESSAGE });
  }

  const token = generateToken();
  const link: ShareLinkRecord = {
    id: randomUuid(),
    orgId: caller.orgId,
    assetId,
    tokenHash: hashShareLinkToken(token),
    role,
    audience,
    expiresAt,
    revokedAt: null,
    revokedBy: null,
    createdBy: caller.userId,
    createdAt: ctx.store.nowIso(),
    seq: ctx.store.nextSeq(),
  };
  ctx.store.workspace.shareLinks.push(link);
  ctx.store.audit(
    caller.orgId,
    'workspace.share_link_created',
    'asset',
    assetId,
    {
      shareLinkId: link.id,
      role,
      audience,
      expiresAt,
    },
    caller.userId,
  );
  const created: CreatedShareLinkResponse = {
    id: link.id,
    token,
    url: `/share/${token}`,
    role: link.role,
    audience: link.audience,
    expiresAt: link.expiresAt,
    createdBy: link.createdBy,
    createdAt: link.createdAt,
  };
  return jsonResponse(created, 201, ctx.requestId);
}

export async function handleUpdateShareLink(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  const linkId = parseUuid(ctx.params.linkId ?? '');
  if (!linkId) return invalid(ctx.requestId, [fieldError('/linkId', 'invalid', 'Use a valid UUID.')]);
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;
  const shape = [...collectUnknownFields(obj, PATCH_KEYS), ...stringTypeErrors(obj, ['role', 'expiresAt'])];
  if (shape.length > 0) return invalid(ctx.requestId, shape);

  // A field left out keeps its value; a present role must parse, as the server does. An explicit
  // null expiresAt takes the end date off, where an absent one leaves it.
  const rawRole = stringField(obj, 'role');
  let newRole: ReturnType<typeof parseGrantRole>;
  if (rawRole !== undefined) {
    newRole = parseGrantRole(rawRole);
    if (newRole === undefined) return invalid(ctx.requestId, [roleError()]);
  }
  const rawExpiresAt = stringField(obj, 'expiresAt');
  const clearingExpiry = 'expiresAt' in obj && obj.expiresAt === null;

  const caller = auth.caller;
  if (caller.role === 'guest') return errorResponse('permission_denied', ctx.requestId);
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (asset.trashedAt !== null) return errorResponse('asset_trashed', ctx.requestId);
  const ceiling = grantCeiling(assetAccess(ctx.store, asset, caller));
  if (ceiling === null) return errorResponse('permission_denied', ctx.requestId);
  if (newRole !== undefined && grantRoleRank(newRole) > grantRoleRank(ceiling)) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const nowMs = Date.now();
  let expiryMs: number | null = null;
  if (rawExpiresAt !== undefined) {
    expiryMs = validLinkExpiryMs(rawExpiresAt, nowMs);
    if (expiryMs === null) return invalid(ctx.requestId, [expiryError()]);
  }
  const link = findLink(ctx.store, caller.orgId, assetId, linkId);
  if (!link) return errorResponse('not_found', ctx.requestId);
  if (link.revokedAt !== null) {
    return errorResponse('conflict', ctx.requestId, { message: SHARE_LINK_REVOKED_MESSAGE });
  }
  // A new expiry, or taking the date off, on a link that already expired brings it back to
  // life: the cap applies again, and the revived role must fit the caller's ceiling.
  const reviving = isShareLinkExpired(link, nowMs) && (clearingExpiry || expiryMs !== null);
  const previousRole = link.role;
  const effectiveRole = newRole ?? previousRole;
  if (reviving && grantRoleRank(effectiveRole) > grantRoleRank(ceiling)) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (
    reviving &&
    liveShareLinkCount(ctx.store, caller.orgId, assetId, nowMs, link.id) >= MAX_LIVE_SHARE_LINKS
  ) {
    return errorResponse('conflict', ctx.requestId, { message: LIVE_LINKS_FULL_MESSAGE });
  }

  const previousExpiry = link.expiresAt;
  const shortened =
    expiryMs !== null && (link.expiresAt === null || expiryMs < Date.parse(link.expiresAt));
  const lowered = grantRoleRank(effectiveRole) < grantRoleRank(previousRole);
  if (newRole !== undefined) link.role = newRole;
  if (clearingExpiry) link.expiresAt = null;
  if (expiryMs !== null) link.expiresAt = new Date(expiryMs).toISOString();
  ctx.store.audit(
    caller.orgId,
    'workspace.share_link_changed',
    'asset',
    assetId,
    {
      shareLinkId: link.id,
      from: previousRole,
      to: effectiveRole,
      // As sent, null when left out or taken off: the server records the change, not the state.
      expiresAt: rawExpiresAt ?? null,
      expiresAtFrom: previousExpiry,
      expiresAtTo: link.expiresAt,
    },
    caller.userId,
  );
  // One event per change: a lowered role is the stronger reason when both happen.
  if (lowered) {
    publishShareLinkRevoked(ctx.store, caller.orgId, assetId, link.id, 'role_lowered');
  } else if (shortened) {
    publishShareLinkRevoked(ctx.store, caller.orgId, assetId, link.id, 'expiry_shortened');
  }
  return jsonResponse(describeLink(ctx.store, asset, link, nowMs), 200, ctx.requestId);
}

export function handleRevokeShareLink(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  const linkId = parseUuid(ctx.params.linkId ?? '');
  if (!linkId) return invalid(ctx.requestId, [fieldError('/linkId', 'invalid', 'Use a valid UUID.')]);

  const caller = auth.caller;
  if (caller.role === 'guest') return errorResponse('permission_denied', ctx.requestId);
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (asset.trashedAt !== null) return errorResponse('asset_trashed', ctx.requestId);
  if (grantCeiling(assetAccess(ctx.store, asset, caller)) === null) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  const link = findLink(ctx.store, caller.orgId, assetId, linkId);
  if (!link) return errorResponse('not_found', ctx.requestId);
  // A link that is already revoked answers the same and emits nothing more.
  if (link.revokedAt !== null) return noContentResponse(ctx.requestId);

  link.revokedAt = ctx.store.nowIso();
  link.revokedBy = caller.userId;
  ctx.store.audit(
    caller.orgId,
    'workspace.share_link_revoked',
    'asset',
    assetId,
    { shareLinkId: link.id },
    caller.userId,
  );
  publishShareLinkRevoked(ctx.store, caller.orgId, assetId, link.id, 'revoked');
  return noContentResponse(ctx.requestId);
}

/** The caller's own role raised to the link's role, never lowered; an owner stays an owner. */
function raisedRole(own: string, linkRole: ShareLinkRecord['role']): string {
  const rank = (role: string): number =>
    role === 'owner' ? 3 : role === 'editor' ? 2 : role === 'commenter' ? 1 : 0;
  return rank(own) >= rank(linkRole) ? own : linkRole;
}

export async function handleOpenShareLink(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;
  const shape = [...collectUnknownFields(obj, OPEN_KEYS), ...stringTypeErrors(obj, ['token', 'linkId'])];
  if (shape.length > 0) return invalid(ctx.requestId, shape);
  const token = stringField(obj, 'token');
  const rawLinkId = stringField(obj, 'linkId');
  const hasToken = token !== undefined && token !== '';
  const hasLinkId = rawLinkId !== undefined && rawLinkId !== '';
  if (hasToken && hasLinkId) {
    return invalid(ctx.requestId, [
      fieldError('/linkId', 'invalid', 'Give exactly one of token or linkId, not both.'),
    ]);
  }
  if (!hasToken && !hasLinkId) {
    return invalid(ctx.requestId, [fieldError('/token', 'invalid', 'Give the share link token.')]);
  }

  const caller: CallerContext = auth.caller;
  // By token the first open records the caller's use; by id only a caller with a use row gets
  // in, and nothing new is recorded, as the server's link_access_by_id does.
  let link: ShareLinkRecord | undefined;
  if (hasToken) {
    link = shareLinkByTokenHash(ctx.store, caller.orgId, hashShareLinkToken(token));
  } else {
    const linkId = rawLinkId ? parseUuid(rawLinkId) : null;
    if (!linkId) {
      return invalid(ctx.requestId, [fieldError('/linkId', 'invalid', 'Use a valid UUID.')]);
    }
    const found = ctx.store.workspace.shareLinks.find(
      (l) => l.orgId === caller.orgId && l.id === linkId,
    );
    const used =
      found !== undefined &&
      ctx.store.workspace.shareLinkUses.some(
        (u) => u.orgId === caller.orgId && u.linkId === found.id && u.userId === caller.userId,
      );
    link = used ? found : undefined;
  }
  if (!link) return errorResponse('not_found', ctx.requestId);

  // The checks an open makes, in order (the server's `admit`): a guest never opens a members
  // link; revoked and expired answer so; a trashed or gone asset is not found; a creator who no
  // longer qualifies answers as revoked.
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

  if (hasToken) recordShareLinkUse(ctx.store, caller.orgId, link.id, caller.userId);
  // The link raises only the role; every can* flag stays the caller's own, and nothing beyond
  // this answer changes: an open gives no lasting access. A single-file answer carries the
  // current version, as the server's load_view does for a file kind.
  const view = toAssetResponse(ctx.store, asset, caller, { detail: true });
  const opened: OpenedShareLinkResponse = {
    asset: { ...view, access: { ...view.access, role: raisedRole(view.access.role, link.role) } },
    link: { id: link.id, role: link.role, expiresAt: link.expiresAt },
  };
  return jsonResponse(opened, 200, ctx.requestId);
}
