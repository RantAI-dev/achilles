import type { components } from '../../api/schema.gen';
import { randomUuid } from '../../lib/randomUuid';
import { errorResponse, fieldError, type FieldError, jsonResponse, noContentResponse, parseRawQuery, parseUuid } from '../http';
import { publishSpacePeopleRemoved, spaceAccessLevels, spacePeople } from '../accessRevokedEvents';
import { isOrgAdmin, mayCreateIn, spaceOf, spaceRelation, toSpaceResponse, type SpaceRelation } from '../workspaceAccess';
import { decodeWorkspaceCursor, encodeWorkspaceCursor, keysetPage, listScope, parseWorkspaceLimit, type KeyedRow } from '../workspaceLists';
import { activeManagerCount, upsertSpaceManager } from '../workspaceTeamSpaces';
import type { SpaceDefaultAccess, SpaceRecord, SpaceVisibility } from '../workspaceStore';
import { readWorkspaceBody } from '../workspaceBody';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { isEligibleTeamMember } from './teamsValidate';
import {
  CREATE_SPACE_KEYS,
  descriptionError,
  firstParseError,
  nameError,
  PATCH_SPACE_KEYS,
  parseSpaceShape,
  type SpaceWriteFields,
} from './workspaceSpaceValidate';

type SpaceResponse = components['schemas']['SpaceResponse'];

const DEFAULT_ICON: Record<SpaceVisibility, string> = { company: 'book', team: 'users', private: 'lock' };

function invalid(requestId: string, errors: FieldError[]): Response {
  return errorResponse('invalid_request', requestId, { errors });
}

/** The Space the path names, when it belongs to the caller's org. */
export function orgSpace(ctx: RequestContext, caller: CallerContext, spaceId: string): SpaceRecord | undefined {
  return spaceOf(ctx.store, caller.orgId, spaceId);
}

/** The Space the path names, when the caller can view it: anything else is 404, never 403. */
export function viewedSpace(ctx: RequestContext, caller: CallerContext, spaceId: string): { space: SpaceRecord; rel: SpaceRelation } | null {
  const space = orgSpace(ctx, caller, spaceId);
  if (!space) return null;
  const rel = spaceRelation(ctx.store, space, caller);
  return rel.viewer ? { space, rel } : null;
}

function isTeamDefault(ctx: RequestContext, space: SpaceRecord): boolean {
  // Any team's link keeps the flag, including several teams on one company Space.
  return [...ctx.store.teams.values()].some(
    (t) => t.orgId === space.orgId && t.defaultSpaceId === space.id
  );
}

/** The fields of a Space the caller may create: a team needs a team, a private Space lists its managers. */
function createDomainErrors(fields: SpaceWriteFields): FieldError[] {
  const errors: FieldError[] = [];
  // A missing name reads as an empty one, which the server refuses as invalid on /name.
  const nameProblem = nameError(fields.name ?? '');
  if (nameProblem) errors.push(nameProblem);
  if (fields.description !== undefined) {
    const error = descriptionError(fields.description);
    if (error) errors.push(error);
  }
  if (fields.visibility === 'team' && fields.teamId === undefined) errors.push(fieldError('/teamId', 'invalid', 'A team Space needs a teamId.'));
  if (fields.visibility !== 'team' && fields.teamId !== undefined) errors.push(fieldError('/teamId', 'invalid', 'Only a team Space names a team.'));
  if (fields.visibility !== 'private' && (fields.memberIds?.length ?? 0) > 0) {
    errors.push(fieldError('/memberIds', 'invalid', 'Only a private Space lists members.'));
  }
  return errors;
}

/**
 * The member rows a new Space starts with: named managers, then named members, each person once (a manager
 * wins). A private Space's creator manages it unless already named a manager, and is then listed last.
 */
function initialRows(fields: SpaceWriteFields, visibility: SpaceVisibility, creatorId: string): { userId: string; role: 'manager' | 'member' }[] {
  const seen = new Set<string>();
  const rows: { userId: string; role: 'manager' | 'member' }[] = [];
  for (const [userIds, role] of [[fields.managerIds ?? [], 'manager'], [fields.memberIds ?? [], 'member']] as const) {
    for (const userId of userIds) {
      if (seen.has(userId)) continue;
      seen.add(userId);
      rows.push({ userId, role });
    }
  }
  if (visibility !== 'private' || rows.some((row) => row.userId === creatorId && row.role === 'manager')) return rows;
  return [...rows.filter((row) => row.userId !== creatorId), { userId: creatorId, role: 'manager' }];
}

export function handleListSpaces(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const query = parseRawQuery(ctx.rawQuery);
  const sort = query.values.get('sort') ?? 'name';
  const errors: FieldError[] = [];
  if (sort !== 'name' && sort !== '-name') errors.push(fieldError('/sort', 'invalid', 'Use name or -name.'));
  const limit = parseWorkspaceLimit(query.values.get('limit'));
  if (!limit.ok) errors.push(limit.error);
  const scope = listScope({ sort });
  let after = null;
  if (query.values.has('cursor')) {
    after = decodeWorkspaceCursor(query.values.get('cursor') ?? '', scope);
    if (after === null) errors.push(fieldError('/cursor', 'invalid', 'Cursor is invalid.'));
  }
  if (errors.length > 0 || !limit.ok) return invalid(ctx.requestId, errors);

  const caller = auth.caller;
  const rows: KeyedRow<SpaceResponse>[] = [];
  for (const space of ctx.store.workspace.spaces.values()) {
    if (space.orgId !== caller.orgId || !spaceRelation(ctx.store, space, caller).viewer) continue;
    rows.push({ id: space.id, k: [space.name], item: toSpaceResponse(ctx.store, space, caller) });
  }
  const page = keysetPage(rows, sort === '-name', after, limit.limit);
  const nextCursor = page.hasMore && page.last ? encodeWorkspaceCursor(scope, page.last) : null;
  return jsonResponse({ data: page.data, nextCursor }, 200, ctx.requestId);
}

export async function handleCreateSpace(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;
  const shape = parseSpaceShape(obj, CREATE_SPACE_KEYS, false);
  // The server parses the body before its guest check and answers with the first field it refuses.
  const refused = shape.ok ? [] : [...shape.errors];
  if (!('visibility' in obj) || obj.visibility === null) {
    refused.push(fieldError('/visibility', 'invalid', 'Use company, team or private.'));
  }
  if (!shape.ok || refused.length > 0) return invalid(ctx.requestId, [firstParseError(refused)]);

  const caller = auth.caller;
  if (caller.role === 'guest') return errorResponse('permission_denied', ctx.requestId);
  const fields = shape.fields;
  const errors = createDomainErrors(fields);
  if (errors.length > 0) return invalid(ctx.requestId, [errors[0]]);

  const visibility = fields.visibility as SpaceVisibility;
  const teamId = visibility === 'team' ? (fields.teamId ?? null) : null;
  // The caller's standing comes before the team's existence: the server checks the team lead before its foreign key.
  if (!mayCreateIn(ctx.store, caller, visibility, teamId)) return errorResponse('permission_denied', ctx.requestId);

  for (const [key, list] of [['managerIds', fields.managerIds ?? []], ['memberIds', fields.memberIds ?? []]] as const) {
    for (const [index, userId] of list.entries()) {
      if (!isEligibleTeamMember(ctx.store, caller.orgId, userId)) {
        return invalid(ctx.requestId, [fieldError(`/${key}/${index}`, 'invalid', 'Use an active or invited non-guest member of this organization.')]);
      }
    }
  }
  // Like the server's foreign key, a missing team fails only after every named person is checked.
  const team = teamId === null ? undefined : ctx.store.teams.get(teamId);
  if (teamId !== null && (!team || team.orgId !== caller.orgId)) {
    return invalid(ctx.requestId, [fieldError('/teamId', 'invalid', 'The team is not in this organization.')]);
  }

  const now = ctx.store.nowIso();
  const space: SpaceRecord = {
    id: randomUuid(),
    orgId: caller.orgId,
    name: (fields.name ?? '').trim(),
    description: fields.description ?? '',
    visibility,
    defaultAccess: (fields.defaultAccess ?? (visibility === 'company' ? 'view' : 'edit')) as SpaceDefaultAccess,
    teamId,
    icon: fields.icon ?? DEFAULT_ICON[visibility],
    createdAt: now,
    updatedAt: now,
  };
  ctx.store.workspace.spaces.set(space.id, space);

  for (const row of initialRows(fields, visibility, caller.userId)) {
    const orgAdmin = isOrgAdmin(ctx.store.findMembership(caller.orgId, row.userId)?.role ?? 'member');
    ctx.store.workspace.spaceMembers.push({ orgId: caller.orgId, spaceId: space.id, userId: row.userId, role: row.role, orgAdmin });
  }
  ctx.store.audit(caller.orgId, 'workspace.space_created', 'space', space.id);

  return jsonResponse(toSpaceResponse(ctx.store, space, caller), 201, ctx.requestId);
}

export function handleGetSpace(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const spaceId = parseUuid(ctx.params.spaceId ?? '');
  if (!spaceId) return invalid(ctx.requestId, [fieldError('/spaceId', 'invalid', 'Use a valid UUID.')]);
  const seen = viewedSpace(ctx, auth.caller, spaceId);
  if (!seen) return errorResponse('not_found', ctx.requestId);
  return jsonResponse(toSpaceResponse(ctx.store, seen.space, auth.caller), 200, ctx.requestId);
}

export async function handleUpdateSpace(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const spaceId = parseUuid(ctx.params.spaceId ?? '');
  if (!spaceId) return invalid(ctx.requestId, [fieldError('/spaceId', 'invalid', 'Use a valid UUID.')]);
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;
  const shape = parseSpaceShape(obj, PATCH_SPACE_KEYS, true);
  if (!shape.ok) return invalid(ctx.requestId, shape.errors);

  const caller = auth.caller;
  const seen = viewedSpace(ctx, caller, spaceId);
  if (!seen) return errorResponse('not_found', ctx.requestId);
  if (!seen.rel.manager) return errorResponse('permission_denied', ctx.requestId);
  const { space } = seen;
  const fields = shape.fields;

  const errors: FieldError[] = [];
  if (fields.name !== undefined) {
    const error = nameError(fields.name);
    if (error) errors.push(error);
  }
  if (fields.description !== undefined) {
    const error = descriptionError(fields.description);
    if (error) errors.push(error);
  }
  if (errors.length > 0) return invalid(ctx.requestId, errors);

  const visibility = (fields.visibility ?? space.visibility) as SpaceVisibility;
  const teamIdAsked = fields.teamId !== undefined ? fields.teamId : space.teamId;
  const teamId = visibility === 'team' ? teamIdAsked : null;
  const visibilityChanged = visibility !== space.visibility;
  const teamChanged = teamId !== space.teamId;

  // A team's default Space follows the team: its visibility and team are the team's to change.
  // Judged on the team asked for, also when the visibility would drop it, as on the server.
  if (isTeamDefault(ctx, space) && (visibilityChanged || teamIdAsked !== space.teamId)) {
    return errorResponse('conflict', ctx.requestId, { message: 'This Space belongs to a team. Change it from the team.' });
  }
  if (visibility === 'team' && teamId === null) {
    return invalid(ctx.requestId, [fieldError('/teamId', 'invalid', 'A team Space needs a teamId.')]);
  }
  if (visibility !== 'team' && fields.teamId) {
    return invalid(ctx.requestId, [fieldError('/teamId', 'invalid', 'Only a team Space names a team.')]);
  }
  if ((visibilityChanged || teamChanged) && !mayCreateIn(ctx.store, caller, visibility, teamId)) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (teamId !== null) {
    const team = ctx.store.teams.get(teamId);
    if (!team || team.orgId !== caller.orgId) {
      return invalid(ctx.requestId, [fieldError('/teamId', 'invalid', 'The team is not in this organization.')]);
    }
  }

  const nextName = fields.name !== undefined ? fields.name.trim() : space.name;
  const nextDescription = fields.description ?? space.description;
  const nextAccess = (fields.defaultAccess ?? space.defaultAccess) as SpaceDefaultAccess;
  const nextIcon = fields.icon ?? space.icon;
  const changed =
    nextName !== space.name ||
    nextDescription !== space.description ||
    nextAccess !== space.defaultAccess ||
    nextIcon !== space.icon ||
    visibilityChanged ||
    teamChanged;
  if (!changed) return jsonResponse(toSpaceResponse(ctx.store, space, caller), 200, ctx.requestId);

  // Who holds the Space now, before the visibility/team rows move: a change that drops
  // anyone's effective role — cutting implicit readers off, lowering defaultAccess, or
  // demoting a lead whose team is replaced — frames exactly those people, as the server's
  // tuple diff does.
  const levelsBefore =
    visibilityChanged || teamChanged || nextAccess !== space.defaultAccess
      ? spaceAccessLevels(ctx.store, caller.orgId, space.id)
      : null;

  // Entering private adds the caller as its manager only when no manager is left; leaving private drops the rows.
  if (visibility === 'private' && space.visibility !== 'private') {
    const managed = ctx.store.workspace.spaceMembers.some((m) => m.spaceId === space.id && m.role === 'manager');
    if (!managed) {
      const orgAdmin = isOrgAdmin(caller.role);
      ctx.store.workspace.spaceMembers.push({ orgId: caller.orgId, spaceId: space.id, userId: caller.userId, role: 'manager', orgAdmin });
    }
  }
  if (visibility !== 'private' && space.visibility === 'private') {
    ctx.store.workspace.spaceMembers = ctx.store.workspace.spaceMembers.filter((m) => m.spaceId !== space.id);
  }
  Object.assign(space, {
    name: nextName,
    description: nextDescription,
    defaultAccess: nextAccess,
    icon: nextIcon,
    visibility,
    teamId,
    updatedAt: ctx.store.nowIso(),
  });
  ctx.store.audit(caller.orgId, 'workspace.space_updated', 'space', space.id);
  if (levelsBefore) {
    const levelsAfter = spaceAccessLevels(ctx.store, caller.orgId, space.id);
    publishSpacePeopleRemoved(
      ctx.store,
      caller.orgId,
      space.id,
      [...levelsBefore]
        .filter(([userId, level]) => (levelsAfter.get(userId) ?? 0) < level)
        .map(([userId]) => userId)
    );
  }
  return jsonResponse(toSpaceResponse(ctx.store, space, caller), 200, ctx.requestId);
}

type SpaceRecoveryResponse = components['schemas']['SpaceRecoveryResponse'];

/** Whether the Space is locked: a legacy team Space with no team, or a private Space with no active manager. */
function spaceNeedsRecovery(ctx: RequestContext, space: SpaceRecord): boolean {
  if (space.visibility === 'team' && space.teamId === null) return true;
  if (space.visibility !== 'private') return false;
  return activeManagerCount(ctx.store, space) === 0;
}

function recoveryResponse(ctx: RequestContext, space: SpaceRecord): SpaceRecoveryResponse {
  let assetCount = 0;
  for (const asset of ctx.store.workspace.assets.values()) {
    if (asset.spaceId === space.id && asset.trashedAt === null) assetCount += 1;
  }
  return {
    id: space.id,
    name: space.name,
    visibility: space.visibility,
    legacyBroken: space.visibility === 'team' && space.teamId === null,
    assetCount,
  };
}

/** Lists locked Spaces for an org owner or admin, by name. A healthy private Space never appears. */
export function handleListSpaceRecovery(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const caller = auth.caller;
  if (!isOrgAdmin(caller.role)) return errorResponse('permission_denied', ctx.requestId);

  const query = parseRawQuery(ctx.rawQuery);
  const errors: FieldError[] = [];
  const limit = parseWorkspaceLimit(query.values.get('limit'));
  if (!limit.ok) errors.push(limit.error);
  const scope = listScope({ recovery: 'spaces' });
  let after = null;
  if (query.values.has('cursor')) {
    after = decodeWorkspaceCursor(query.values.get('cursor') ?? '', scope);
    // The key must be exactly one non-empty name with a UUID id: an empty key, a
    // non-UUID id, or another list's cursor shape is a 400, never a silent first page.
    if (
      after === null ||
      after.k.length !== 1 ||
      after.k[0] === '' ||
      parseUuid(after.id) === null
    ) {
      errors.push(fieldError('/cursor', 'invalid', 'Cursor is invalid.'));
      after = null;
    }
  }
  if (errors.length > 0 || !limit.ok) return invalid(ctx.requestId, errors);

  const rows: KeyedRow<SpaceRecoveryResponse>[] = [];
  for (const space of ctx.store.workspace.spaces.values()) {
    if (space.orgId !== caller.orgId || !spaceNeedsRecovery(ctx, space)) continue;
    rows.push({ id: space.id, k: [space.name], item: recoveryResponse(ctx, space) });
  }
  const page = keysetPage(rows, false, after, limit.limit);
  const nextCursor = page.hasMore && page.last ? encodeWorkspaceCursor(scope, page.last) : null;
  return jsonResponse({ data: page.data, nextCursor }, 200, ctx.requestId);
}

/** Takes over one locked Space: the caller becomes a direct manager and a legacy team Space becomes private. */
export function handleRecoverSpace(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const caller = auth.caller;
  const spaceId = parseUuid(ctx.params.spaceId ?? '');
  if (!spaceId) return invalid(ctx.requestId, [fieldError('/spaceId', 'invalid', 'Use a valid UUID.')]);
  if (!isOrgAdmin(caller.role)) return errorResponse('permission_denied', ctx.requestId);
  const space = orgSpace(ctx, caller, spaceId);
  if (!space) return errorResponse('not_found', ctx.requestId);
  if (!spaceNeedsRecovery(ctx, space)) {
    return errorResponse('conflict', ctx.requestId, { message: 'This Space does not need recovery.' });
  }

  const fromVisibility = space.visibility;
  const legacyBroken = space.visibility === 'team' && space.teamId === null;
  const levelsBefore = spaceAccessLevels(ctx.store, caller.orgId, space.id);
  upsertSpaceManager(ctx.store, caller.orgId, space.id, caller.userId);
  // Mirror of the server clearing is_team_default: no team keeps this Space as its
  // default afterwards, so later visibility edits are not refused as a team default.
  for (const team of ctx.store.teams.values()) {
    if (team.defaultSpaceId === space.id) team.defaultSpaceId = null;
  }
  space.visibility = 'private';
  space.teamId = null;
  space.updatedAt = ctx.store.nowIso();
  ctx.store.audit(caller.orgId, 'workspace.space_recovered', 'space', space.id, {
    fromVisibility,
    legacyBroken,
  });
  const levelsAfter = spaceAccessLevels(ctx.store, caller.orgId, space.id);
  publishSpacePeopleRemoved(
    ctx.store,
    caller.orgId,
    space.id,
    [...levelsBefore]
      .filter(([userId, level]) => (levelsAfter.get(userId) ?? 0) < level)
      .map(([userId]) => userId)
  );
  return jsonResponse(toSpaceResponse(ctx.store, space, caller), 200, ctx.requestId);
}

/**
 * Permanently deletes one empty Space the caller manages, mirroring the server: unseen is
 * 404, seen-but-unmanaged (a guest included) is 403, and a team-default or non-empty Space
 * (Trash included) is its own 409 in that order. The demo has no legal holds, so the
 * server's `space_legal_hold` answer has no demo counterpart.
 */
export function handleDeleteSpace(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const caller = auth.caller;
  const spaceId = parseUuid(ctx.params.spaceId ?? '');
  if (!spaceId) return invalid(ctx.requestId, [fieldError('/spaceId', 'invalid', 'Use a valid UUID.')]);
  const seen = viewedSpace(ctx, caller, spaceId);
  if (!seen) return errorResponse('not_found', ctx.requestId);
  if (!seen.rel.manager) return errorResponse('permission_denied', ctx.requestId);
  const { space } = seen;

  if (isTeamDefault(ctx, space)) return errorResponse('space_team_default', ctx.requestId);
  for (const asset of ctx.store.workspace.assets.values()) {
    if (asset.orgId === caller.orgId && asset.spaceId === space.id) {
      return errorResponse('space_not_empty', ctx.requestId);
    }
  }

  const people = spacePeople(ctx.store, caller.orgId, space.id);
  const { visibility, name } = space;
  ctx.store.workspace.spaces.delete(space.id);
  ctx.store.workspace.spaceMembers = ctx.store.workspace.spaceMembers.filter((m) => m.spaceId !== space.id);
  for (const key of [...ctx.store.workspace.guestSpaceAccess.keys()]) {
    const [keyOrg, keySpace] = key.split('\u0000');
    if (keyOrg === caller.orgId && keySpace === space.id) ctx.store.workspace.guestSpaceAccess.delete(key);
  }
  ctx.store.audit(caller.orgId, 'workspace.space_deleted', 'space', space.id, { visibility, name }, caller.userId);
  publishSpacePeopleRemoved(ctx.store, caller.orgId, space.id, people);
  return noContentResponse(ctx.requestId);
}
