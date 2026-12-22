import type { components } from '../../api/schema.gen';
import { collectUnknownFields, errorResponse, fieldError, type FieldError, jsonResponse, noContentResponse, parseRawQuery, parseUuid } from '../http';
import { publishSpaceMemberRemoved } from '../accessRevokedEvents';
import { isOrgAdmin, spaceRelation } from '../workspaceAccess';
import { decodeWorkspaceCursor, encodeWorkspaceCursor, keysetPage, listScope, parseWorkspaceLimit, type KeyedRow } from '../workspaceLists';
import type { SpaceMemberRecord, SpaceMemberRole } from '../workspaceStore';
import { readWorkspaceBody } from '../workspaceBody';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { isEligibleTeamMember } from './teamsValidate';
import { orgSpace, viewedSpace } from './workspaceSpaces';

type SpaceMemberResponse = components['schemas']['SpaceMemberResponse'];

const SET_MEMBER_KEYS = new Set(['role']);
const LAST_MANAGER = 'Add another manager before you remove the last one.';

function invalid(requestId: string, errors: FieldError[]): Response {
  return errorResponse('invalid_request', requestId, { errors });
}

function managerRows(ctx: RequestContext, spaceId: string): SpaceMemberRecord[] {
  return ctx.store.workspace.spaceMembers.filter((m) => m.spaceId === spaceId && m.role === 'manager');
}

function memberRow(ctx: RequestContext, spaceId: string, userId: string): SpaceMemberRecord | undefined {
  return ctx.store.workspace.spaceMembers.find((m) => m.spaceId === spaceId && m.userId === userId);
}

function displayName(ctx: RequestContext, userId: string): string {
  return ctx.store.users.get(userId)?.displayName ?? '';
}

export function handleListSpaceMembers(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const spaceId = parseUuid(ctx.params.spaceId ?? '');
  if (!spaceId) return invalid(ctx.requestId, [fieldError('/spaceId', 'invalid', 'Use a valid UUID.')]);
  const seen = viewedSpace(ctx, auth.caller, spaceId);
  if (!seen) return errorResponse('not_found', ctx.requestId);

  const query = parseRawQuery(ctx.rawQuery);
  const limit = parseWorkspaceLimit(query.values.get('limit'));
  const scope = listScope({ spaceId });
  const errors: FieldError[] = limit.ok ? [] : [limit.error];
  let after = null;
  if (query.values.has('cursor')) {
    after = decodeWorkspaceCursor(query.values.get('cursor') ?? '', scope);
    if (after === null) errors.push(fieldError('/cursor', 'invalid', 'Cursor is invalid.'));
  }
  if (errors.length > 0 || !limit.ok) return invalid(ctx.requestId, errors);

  // Managers first, then by name, then by id: the order the server's keyset uses.
  const rows: KeyedRow<SpaceMemberResponse>[] = ctx.store.workspace.spaceMembers
    .filter((m) => m.spaceId === spaceId)
    .map((m) => {
      const name = displayName(ctx, m.userId);
      const item: SpaceMemberResponse = { userId: m.userId, displayName: name, role: m.role };
      return { id: m.userId, k: [m.role === 'manager' ? '0' : '1', name], item };
    });
  const page = keysetPage(rows, false, after, limit.limit);
  const nextCursor = page.hasMore && page.last ? encodeWorkspaceCursor(scope, page.last) : null;
  return jsonResponse({ data: page.data, nextCursor }, 200, ctx.requestId);
}

export async function handleSetSpaceMember(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const spaceId = parseUuid(ctx.params.spaceId ?? '');
  if (!spaceId) return invalid(ctx.requestId, [fieldError('/spaceId', 'invalid', 'Use a valid UUID.')]);
  const userId = parseUuid(ctx.params.userId ?? '');
  if (!userId) return invalid(ctx.requestId, [fieldError('/userId', 'invalid', 'Use a valid UUID.')]);
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;
  const shape = collectUnknownFields(obj, SET_MEMBER_KEYS);
  if (obj.role !== undefined && obj.role !== null && typeof obj.role !== 'string') {
    shape.push(fieldError('/role', 'invalid_type', 'role must be a string.'));
  } else if (obj.role !== 'manager' && obj.role !== 'member') {
    // The server reads the role before any check on the Space, so a missing role is a 400 for every caller.
    shape.push(fieldError('/role', 'invalid', 'Use manager or member.'));
  }
  if (shape.length > 0) return invalid(ctx.requestId, shape);
  const role = obj.role as SpaceMemberRole;

  const caller = auth.caller;
  const seen = viewedSpace(ctx, caller, spaceId);
  if (!seen) return errorResponse('not_found', ctx.requestId);
  if (!seen.rel.manager) return errorResponse('permission_denied', ctx.requestId);
  if (role === 'member' && seen.space.visibility !== 'private') {
    return invalid(ctx.requestId, [fieldError('/role', 'invalid', 'Only a private Space lists members.')]);
  }
  if (!isEligibleTeamMember(ctx.store, caller.orgId, userId)) {
    return invalid(ctx.requestId, [fieldError('/userId', 'invalid', 'Use an active or invited non-guest member of this organization.')]);
  }

  const row = memberRow(ctx, spaceId, userId);
  if (row && role === 'member' && row.role === 'manager' && managerRows(ctx, spaceId).length === 1) {
    return errorResponse('conflict', ctx.requestId, { message: LAST_MANAGER });
  }
  const orgAdmin = isOrgAdmin(ctx.store.findMembership(caller.orgId, userId)?.role ?? 'member');
  // Lowering manager to member takes the manager tuples away, as the server's tuple diff does:
  // the person is framed so their open file and lists re-read.
  const lowered = row?.role === 'manager' && role === 'member';
  if (row) {
    row.role = role;
    row.orgAdmin = orgAdmin;
  } else {
    ctx.store.workspace.spaceMembers.push({ orgId: caller.orgId, spaceId, userId, role, orgAdmin });
  }
  ctx.store.audit(caller.orgId, 'workspace.space_member_set', 'space', spaceId, { userId, role });
  if (lowered) publishSpaceMemberRemoved(ctx.store, caller.orgId, spaceId, userId);
  return jsonResponse({ userId, displayName: displayName(ctx, userId), role }, 200, ctx.requestId);
}

export function handleRemoveSpaceMember(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const spaceId = parseUuid(ctx.params.spaceId ?? '');
  if (!spaceId) return invalid(ctx.requestId, [fieldError('/spaceId', 'invalid', 'Use a valid UUID.')]);
  const userId = parseUuid(ctx.params.userId ?? '');
  if (!userId) return invalid(ctx.requestId, [fieldError('/userId', 'invalid', 'Use a valid UUID.')]);

  const caller: CallerContext = auth.caller;
  const space = orgSpace(ctx, caller, spaceId);
  if (!space) return errorResponse('not_found', ctx.requestId);
  const rel = spaceRelation(ctx.store, space, caller);
  const self = userId === caller.userId;
  // Removing someone else needs manage rights: a viewer learns it is forbidden, anyone else gets 404.
  if (!self && !rel.manager) return errorResponse(rel.viewer ? 'permission_denied' : 'not_found', ctx.requestId);
  const row = memberRow(ctx, spaceId, userId);
  if (!row) return errorResponse('not_found', ctx.requestId);
  if (row.role === 'manager' && space.visibility === 'private' && managerRows(ctx, spaceId).length === 1) {
    return errorResponse('conflict', ctx.requestId, { message: LAST_MANAGER });
  }
  ctx.store.workspace.spaceMembers = ctx.store.workspace.spaceMembers.filter((m) => m !== row);
  ctx.store.audit(caller.orgId, 'workspace.space_member_removed', 'space', spaceId, { userId });
  publishSpaceMemberRemoved(ctx.store, caller.orgId, spaceId, userId);
  return noContentResponse(ctx.requestId);
}
