import type { components } from '../../api/schema.gen';
import { randomUuid } from '../../lib/randomUuid';
import { publishGrantRevoked } from '../accessRevokedEvents';
import {
  collectUnknownFields,
  errorResponse,
  fieldError,
  type FieldError,
  jsonResponse,
  noContentResponse,
  parseRawQuery,
  parseUuid,
} from '../http';
import { assetAccess, viewedAsset } from '../workspaceAccess';
import {
  grantBySubject,
  grantCeiling,
  grantRoleRank,
  isNewOrRaised,
  parseGrantRole,
  resolveShareSubject,
  writeShareNotification,
  type GrantSubjectRef,
} from '../workspaceGrantAccess';
import { decodeWorkspaceCursor, encodeWorkspaceCursor, keysetPage, listScope, parseGrantLimit, type KeyedRow } from '../workspaceLists';
import type { AssetGrantRecord } from '../workspaceStore';
import type { DemoStore } from '../store';
import { readWorkspaceBody } from '../workspaceBody';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';

type AssetGrantResponse = components['schemas']['AssetGrantResponse'];

const CREATE_KEYS = new Set(['email', 'groupId', 'role', 'notify']);
const PATCH_KEYS = new Set(['role']);

function invalid(requestId: string, errors: FieldError[]): Response {
  return errorResponse('invalid_request', requestId, { errors });
}

function roleError(): FieldError {
  return fieldError('/role', 'invalid', 'Role must be viewer, commenter or editor.');
}

/**
 * One stored grant as the API returns it, its subject named (a deleted group or person reads nulls).
 * A chat is named only to a reader who is in it, so an editor outside never learns a private name.
 */
function describeGrant(store: DemoStore, grant: AssetGrantRecord, reader: CallerContext): AssetGrantResponse {
  let displayName: string | null = null;
  let email: string | null = null;
  if (grant.subjectType === 'group') {
    displayName = store.directory.findOrgUserGroup(grant.orgId, grant.subjectId)?.name ?? null;
  } else if (grant.subjectType === 'conversation') {
    const conv = store.chat.conversations.get(grant.subjectId);
    if (conv && store.chat.findMember(conv, reader.orgId, reader.userId)) displayName = conv.name;
  } else {
    const user = store.users.get(grant.subjectId);
    const membership = store.findMembership(grant.orgId, grant.subjectId);
    if (user && membership) {
      displayName = user.displayName;
      email = user.email;
    }
  }
  return {
    id: grant.id,
    subject: { type: grant.subjectType, id: grant.subjectId, displayName, email },
    role: grant.role,
    grantedBy: grant.grantedBy,
    createdAt: grant.createdAt,
  };
}

/** Whether the grant names the caller themself; the asset's owner is excluded (theirs is a conflict). */
function isSelfGrant(subject: GrantSubjectRef, caller: CallerContext, ownerId: string): boolean {
  return subject.type === 'user' && subject.id === caller.userId && subject.id !== ownerId;
}

/** The owner as a grant subject is refused by the one writer every grant write passes through. */
function ownerAsSubject(subject: GrantSubjectRef, ownerId: string): boolean {
  return (subject.type === 'user' || subject.type === 'guest') && subject.id === ownerId;
}

export function handleListGrants(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  const query = parseRawQuery(ctx.rawQuery);
  const limit = parseGrantLimit(query.values.get('limit'));
  if (!limit.ok) return invalid(ctx.requestId, [limit.error]);

  const caller = auth.caller;
  // The server's order: guest first, then viewable, then canShare; the cursor is read last.
  if (caller.role === 'guest') return errorResponse('permission_denied', ctx.requestId);
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (grantCeiling(assetAccess(ctx.store, asset, caller)) === null) return errorResponse('permission_denied', ctx.requestId);

  const scope = listScope({ list: 'asset_grants' });
  let after = null;
  if (query.values.has('cursor')) {
    after = decodeWorkspaceCursor(query.values.get('cursor') ?? '', scope);
    if (after === null) return invalid(ctx.requestId, [fieldError('/cursor', 'invalid', 'Cursor is invalid.')]);
  }
  // Newest first by creation sequence (the server's microsecond order key), padded so the
  // cursor's string comparison keeps numeric order.
  const rows: KeyedRow<AssetGrantResponse>[] = ctx.store.workspace.grants
    .filter((g) => g.orgId === caller.orgId && g.assetId === assetId)
    .map((g) => ({ id: g.id, k: [String(g.seq).padStart(16, '0')], item: describeGrant(ctx.store, g, caller) }));
  const page = keysetPage(rows, true, after, limit.limit);
  const nextCursor = page.hasMore && page.last ? encodeWorkspaceCursor(scope, page.last) : null;
  return jsonResponse({ data: page.data, nextCursor }, 200, ctx.requestId);
}

/** The shape errors of a body field that must be a string or a boolean when present and not null. */
function scalarTypeErrors(obj: Record<string, unknown>, stringFields: string[], boolFields: string[]): FieldError[] {
  const errors: FieldError[] = [];
  for (const field of stringFields) {
    if (field in obj && obj[field] !== null && obj[field] !== undefined && typeof obj[field] !== 'string') {
      errors.push(fieldError(`/${field}`, 'invalid_type', `${field} must be a string.`));
    }
  }
  for (const field of boolFields) {
    if (field in obj && obj[field] !== null && obj[field] !== undefined && typeof obj[field] !== 'boolean') {
      errors.push(fieldError(`/${field}`, 'invalid_type', `${field} must be a boolean.`));
    }
  }
  return errors;
}

export async function handleCreateGrant(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;
  const shape = [...collectUnknownFields(obj, CREATE_KEYS), ...scalarTypeErrors(obj, ['email', 'groupId', 'role'], ['notify'])];
  if (shape.length > 0) return invalid(ctx.requestId, shape);

  // Exactly one recipient, read before the role and before any caller check, as the server does.
  const email = typeof obj.email === 'string' ? obj.email : undefined;
  const rawGroupId = typeof obj.groupId === 'string' ? obj.groupId : undefined;
  if (email !== undefined && rawGroupId !== undefined) {
    return invalid(ctx.requestId, [fieldError('/groupId', 'invalid', 'Give an email or a groupId, not both.')]);
  }
  if (email === undefined && rawGroupId === undefined) {
    return invalid(ctx.requestId, [fieldError('/email', 'invalid', 'Give an email or a groupId.')]);
  }
  const groupId = rawGroupId === undefined ? undefined : (parseUuid(rawGroupId) ?? undefined);
  if (rawGroupId !== undefined && groupId === undefined) {
    return invalid(ctx.requestId, [fieldError('/groupId', 'invalid', 'Use a valid UUID.')]);
  }
  const role = typeof obj.role === 'string' ? parseGrantRole(obj.role) : undefined;
  if (role === undefined) return invalid(ctx.requestId, [roleError()]);
  const notify = obj.notify !== false;

  const caller = auth.caller;
  if (caller.role === 'guest') return errorResponse('permission_denied', ctx.requestId);
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (asset.trashedAt !== null) return errorResponse('asset_trashed', ctx.requestId);
  const ceiling = grantCeiling(assetAccess(ctx.store, asset, caller));
  if (ceiling === null) return errorResponse('permission_denied', ctx.requestId);
  const subject =
    groupId !== undefined
      ? resolveShareSubject(ctx.store, caller.orgId, { groupId })
      : email === undefined
        ? undefined
        : resolveShareSubject(ctx.store, caller.orgId, { email });
  if (!subject) return errorResponse('share_recipient_not_found', ctx.requestId);
  if (isSelfGrant(subject, caller, asset.ownerId)) return errorResponse('share_self_grant', ctx.requestId);
  if (grantRoleRank(role) > grantRoleRank(ceiling)) return errorResponse('permission_denied', ctx.requestId);
  if (ownerAsSubject(subject, asset.ownerId)) return errorResponse('conflict', ctx.requestId);

  const existing = grantBySubject(ctx.store, caller.orgId, assetId, subject);
  const previous = existing?.role;
  let grant: AssetGrantRecord;
  if (existing) {
    existing.role = role;
    grant = existing;
  } else {
    grant = {
      id: randomUuid(),
      orgId: caller.orgId,
      assetId,
      subjectType: subject.type,
      subjectId: subject.id,
      role,
      grantedBy: caller.userId,
      createdAt: ctx.store.nowIso(),
      seq: ctx.store.nextSeq(),
    };
    ctx.store.workspace.grants.push(grant);
  }
  ctx.store.audit(caller.orgId, existing ? 'workspace.asset_share_changed' : 'workspace.asset_shared', 'asset', assetId, {
    grantId: grant.id,
    subjectType: subject.type,
    subjectId: subject.id,
    role,
  });
  if (notify && isNewOrRaised(previous, role)) writeShareNotification(ctx.store, asset, subject, caller.userId);
  // Re-sharing at a lower role deletes the old tuples on the server, which frames the person.
  if (previous !== undefined && grantRoleRank(role) < grantRoleRank(previous)) {
    publishGrantRevoked(ctx.store, caller.orgId, assetId, grant.subjectType, grant.subjectId);
  }
  return jsonResponse(describeGrant(ctx.store, grant, caller), existing ? 200 : 201, ctx.requestId);
}

export async function handleUpdateGrant(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  const grantId = parseUuid(ctx.params.grantId ?? '');
  if (!grantId) return invalid(ctx.requestId, [fieldError('/grantId', 'invalid', 'Use a valid UUID.')]);
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;
  const shape = [...collectUnknownFields(obj, PATCH_KEYS), ...scalarTypeErrors(obj, ['role'], [])];
  if (shape.length > 0) return invalid(ctx.requestId, shape);
  const role = typeof obj.role === 'string' ? parseGrantRole(obj.role) : undefined;
  if (role === undefined) return invalid(ctx.requestId, [roleError()]);

  const caller = auth.caller;
  if (caller.role === 'guest') return errorResponse('permission_denied', ctx.requestId);
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (asset.trashedAt !== null) return errorResponse('asset_trashed', ctx.requestId);
  const ceiling = grantCeiling(assetAccess(ctx.store, asset, caller));
  if (ceiling === null) return errorResponse('permission_denied', ctx.requestId);
  // PATCH reads the grant after the share check, DELETE before it: without share rights a missing
  // grant is 403 here and 404 there.
  const grant = ctx.store.workspace.grants.find((g) => g.orgId === caller.orgId && g.assetId === assetId && g.id === grantId);
  if (!grant) return errorResponse('not_found', ctx.requestId);
  const subject: GrantSubjectRef = { type: grant.subjectType, id: grant.subjectId };
  if (isSelfGrant(subject, caller, asset.ownerId)) return errorResponse('share_self_grant', ctx.requestId);
  if (grantRoleRank(role) > grantRoleRank(ceiling)) return errorResponse('permission_denied', ctx.requestId);
  if (ownerAsSubject(subject, asset.ownerId)) return errorResponse('conflict', ctx.requestId);

  const previous = grant.role;
  grant.role = role;
  ctx.store.audit(caller.orgId, 'workspace.asset_share_changed', 'asset', assetId, {
    grantId: grant.id,
    subjectType: subject.type,
    subjectId: subject.id,
    from: previous,
    to: role,
  });
  if (isNewOrRaised(previous, role)) writeShareNotification(ctx.store, asset, subject, caller.userId);
  // A lowered role deletes the old tuples on the server, which frames the person.
  if (grantRoleRank(role) < grantRoleRank(previous)) {
    publishGrantRevoked(ctx.store, caller.orgId, assetId, grant.subjectType, grant.subjectId);
  }
  return jsonResponse(describeGrant(ctx.store, grant, caller), 200, ctx.requestId);
}

export function handleDeleteGrant(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const assetId = parseUuid(ctx.params.assetId ?? '');
  if (!assetId) return invalid(ctx.requestId, [fieldError('/assetId', 'invalid', 'Use a valid UUID.')]);
  const grantId = parseUuid(ctx.params.grantId ?? '');
  if (!grantId) return invalid(ctx.requestId, [fieldError('/grantId', 'invalid', 'Use a valid UUID.')]);

  const caller = auth.caller;
  if (caller.role === 'guest') return errorResponse('permission_denied', ctx.requestId);
  const asset = viewedAsset(ctx.store, caller, assetId);
  if (!asset) return errorResponse('not_found', ctx.requestId);
  if (asset.trashedAt !== null) return errorResponse('asset_trashed', ctx.requestId);
  // DELETE reads the grant before the share check: a missing grant is 404 for every caller.
  const grant = ctx.store.workspace.grants.find((g) => g.orgId === caller.orgId && g.assetId === assetId && g.id === grantId);
  if (!grant) return errorResponse('not_found', ctx.requestId);
  const isOwnUserGrant = grant.subjectType === 'user' && grant.subjectId === caller.userId;
  if (!assetAccess(ctx.store, asset, caller).canShare && !isOwnUserGrant) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (ownerAsSubject({ type: grant.subjectType, id: grant.subjectId }, asset.ownerId)) {
    return errorResponse('conflict', ctx.requestId);
  }
  deleteGrantRecord(ctx.store, caller, grant);
  return noContentResponse(ctx.requestId);
}

/**
 * Deletes one stored grant with its audit row and the revoked frame to its person: the
 * one code the single delete and remove-all both run, so a person removed in bulk is
 * framed exactly as one removed singly.
 */
export function deleteGrantRecord(store: DemoStore, caller: CallerContext, grant: AssetGrantRecord): void {
  store.workspace.grants = store.workspace.grants.filter((g) => g !== grant);
  store.audit(caller.orgId, 'workspace.asset_unshared', 'asset', grant.assetId, {
    grantId: grant.id,
    subjectType: grant.subjectType,
    subjectId: grant.subjectId,
    role: grant.role,
  });
  publishGrantRevoked(store, caller.orgId, grant.assetId, grant.subjectType, grant.subjectId);
}
