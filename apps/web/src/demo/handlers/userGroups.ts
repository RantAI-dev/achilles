import type { components } from '../../api/schema.gen';
import { appearanceErrors, appearanceFields, changedAppearance, patchedAppearance } from '../appearance';
import type { UserGroupRecord } from '../directoryStore';
import { publishMembershipRevoked } from '../accessRevokedEvents';
import {
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  noContentResponse,
  paginate,
  parsePageQuery,
  parseRawQuery,
  parseUuid,
  readJsonObject,
} from '../http';
import type { DemoStore } from '../store';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { buildDirectoryEntry } from './contacts';
import { validateCreateUserGroupShape, validatePatchUserGroupShape } from './directoryValidate';
import { HANDLE_RE, isEligibleTeamMember, validateTeamDescription, validateTeamName } from './teamsValidate';
import { randomUuid } from '../../lib/randomUuid';

type UserGroupResponse = components['schemas']['UserGroupResponse'];
type DirectoryEntryResponse = components['schemas']['DirectoryEntryResponse'];

const ADD_MEMBER_KEYS = new Set(['userId']);

function requireNotGuest(caller: CallerContext, requestId: string): Response | null {
  return caller.role === 'guest' ? errorResponse('permission_denied', requestId) : null;
}

function requireOrgAdmin(caller: CallerContext, requestId: string): Response | null {
  if (caller.role === 'owner' || caller.role === 'admin') return null;
  return errorResponse('permission_denied', requestId);
}

function toUserGroupResponse(store: DemoStore, group: UserGroupRecord): UserGroupResponse {
  return {
    id: group.id,
    handle: group.handle,
    name: group.name,
    description: group.description,
    memberCount: store.directory.countGroupEligibleMembers(store, group.orgId, group.id),
    ...appearanceFields(group),
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
  };
}

function isHandleTaken(
  store: DemoStore,
  orgId: string,
  handle: string,
  excludeGroupId?: string
): boolean {
  for (const group of store.directory.userGroups.values()) {
    if (group.orgId === orgId && group.id !== excludeGroupId && group.handle === handle) {
      return true;
    }
  }
  return false;
}

export function handleListUserGroups(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  // The server parses the page query in the handler, before the service's guest and lookup checks.
  const parsed = parsePageQuery(parseRawQuery(ctx.rawQuery), { strictDecodeKeys: ['limit', 'cursor'] });
  if (!parsed.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: parsed.errors });
  }
  const denied = requireNotGuest(auth.caller, ctx.requestId);
  if (denied) return denied;

  const rows: UserGroupResponse[] = [];
  for (const group of ctx.store.directory.userGroups.values()) {
    if (group.orgId === auth.caller.orgId) {
      rows.push(toUserGroupResponse(ctx.store, group));
    }
  }

  return jsonResponse(paginate(rows, (g) => g.id, parsed.page), 200, ctx.requestId);
}

export async function handleCreateUserGroup(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId);
  }
  const shapeErrors = validateCreateUserGroupShape(obj);
  if (shapeErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  const denied = requireOrgAdmin(auth.caller, ctx.requestId);
  if (denied) return denied;

  const handle = obj.handle as string;
  const rawName = obj.name as string;
  const rawDesc = (obj.description as string | null | undefined) ?? '';
  const rawMemberIds = (obj.memberIds as string[] | null | undefined) ?? [];

  const errors: FieldError[] = appearanceErrors(obj);
  if (!HANDLE_RE.test(handle)) {
    errors.push(
      fieldError(
        '/handle',
        'invalid',
        'Use 1 to 50 lowercase letters, digits, underscores or hyphens, starting with a letter or digit.'
      )
    );
  }
  const nameRes = validateTeamName(rawName);
  if (!nameRes.ok) errors.push(nameRes.error);
  const descRes = validateTeamDescription(rawDesc);
  if (!descRes.ok) errors.push(descRes.error);

  const memberIds: string[] = [];
  const seen = new Set<string>();
  rawMemberIds.forEach((rawId, idx) => {
    const parsedId = parseUuid(rawId);
    if (!parsedId || !isEligibleTeamMember(ctx.store, auth.caller.orgId, parsedId)) {
      errors.push(
        fieldError(
          `/memberIds/${idx}`,
          'invalid',
          'Every member must be an active or invited non-guest member of this organization.'
        )
      );
    } else if (!seen.has(parsedId)) {
      seen.add(parsedId);
      memberIds.push(parsedId);
    }
  });

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  if (isHandleTaken(ctx.store, auth.caller.orgId, handle)) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'This handle is already taken in this organization.',
    });
  }

  const now = ctx.store.nowIso();
  const groupId = randomUuid();
  const group: UserGroupRecord = {
    id: groupId,
    orgId: auth.caller.orgId,
    handle,
    name: nameRes.ok ? nameRes.value : '',
    description: descRes.ok ? descRes.value : '',
    ...patchedAppearance(obj),
    createdAt: now,
    updatedAt: now,
  };
  ctx.store.directory.userGroups.set(groupId, group);

  for (const userId of memberIds) {
    ctx.store.directory.userGroupMembers.push({
      id: randomUuid(),
      orgId: auth.caller.orgId,
      groupId,
      userId,
      createdAt: now,
    });
  }
  // PgTupleWriter records one audit row per tuple, so a batch of members gives one row each.
  for (let i = 0; i < memberIds.length; i += 1) {
    ctx.store.audit(auth.caller.orgId, 'permission.granted', 'user_group', groupId);
  }
  ctx.store.audit(auth.caller.orgId, 'user_group.created', 'user_group', groupId);

  return jsonResponse(toUserGroupResponse(ctx.store, group), 201, ctx.requestId);
}

export function handleGetUserGroup(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const groupId = parseUuid(ctx.params.groupId ?? '');
  if (!groupId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('groupId', 'invalid', 'Use a valid UUID.')],
    });
  }

  const denied = requireNotGuest(auth.caller, ctx.requestId);
  if (denied) return denied;

  const group = ctx.store.directory.findOrgUserGroup(auth.caller.orgId, groupId);
  if (!group) {
    return errorResponse('not_found', ctx.requestId);
  }

  return jsonResponse(toUserGroupResponse(ctx.store, group), 200, ctx.requestId);
}

export async function handleUpdateUserGroup(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId);
  }
  const shapeErrors = validatePatchUserGroupShape(obj);
  if (shapeErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  const groupId = parseUuid(ctx.params.groupId ?? '');
  if (!groupId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('groupId', 'invalid', 'Use a valid UUID.')],
    });
  }

  const denied = requireOrgAdmin(auth.caller, ctx.requestId);
  if (denied) return denied;

  const group = ctx.store.directory.findOrgUserGroup(auth.caller.orgId, groupId);
  if (!group) {
    return errorResponse('not_found', ctx.requestId);
  }

  const errors: FieldError[] = appearanceErrors(obj);
  let nextHandle: string | undefined;
  if ('handle' in obj) {
    if (obj.handle === null) {
      errors.push(fieldError('/handle', 'invalid', 'Handle cannot be null.'));
    } else if (!HANDLE_RE.test(obj.handle as string)) {
      errors.push(
        fieldError(
          '/handle',
          'invalid',
          'Use 1 to 50 lowercase letters, digits, underscores or hyphens, starting with a letter or digit.'
        )
      );
    } else {
      nextHandle = obj.handle as string;
    }
  }

  let nextName: string | undefined;
  if ('name' in obj) {
    if (obj.name === null) {
      errors.push(fieldError('/name', 'invalid', 'Name cannot be null.'));
    } else {
      const res = validateTeamName(obj.name as string);
      if (!res.ok) errors.push(res.error);
      else nextName = res.value;
    }
  }

  let nextDesc: string | undefined;
  if ('description' in obj) {
    if (obj.description === null) {
      errors.push(fieldError('/description', 'invalid', 'Description cannot be null.'));
    } else {
      const res = validateTeamDescription(obj.description as string);
      if (!res.ok) errors.push(res.error);
      else nextDesc = res.value;
    }
  }

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const finalHandle = nextHandle ?? group.handle;
  const finalName = nextName ?? group.name;
  const finalDesc = nextDesc ?? group.description;

  const appearance = patchedAppearance(obj, group);

  const changed =
    finalHandle !== group.handle ||
    finalName !== group.name ||
    finalDesc !== group.description ||
    changedAppearance(group, appearance).length > 0;
  if (!changed) {
    return jsonResponse(toUserGroupResponse(ctx.store, group), 200, ctx.requestId);
  }

  if (finalHandle !== group.handle && isHandleTaken(ctx.store, auth.caller.orgId, finalHandle, group.id)) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'This handle is already taken in this organization.',
    });
  }

  group.handle = finalHandle;
  group.name = finalName;
  group.description = finalDesc;
  Object.assign(group, appearance);
  group.updatedAt = ctx.store.nowIso();
  ctx.store.audit(auth.caller.orgId, 'user_group.updated', 'user_group', group.id);

  return jsonResponse(toUserGroupResponse(ctx.store, group), 200, ctx.requestId);
}

export function handleDeleteUserGroup(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const groupId = parseUuid(ctx.params.groupId ?? '');
  if (!groupId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('groupId', 'invalid', 'Use a valid UUID.')],
    });
  }

  const denied = requireOrgAdmin(auth.caller, ctx.requestId);
  if (denied) return denied;

  const group = ctx.store.directory.findOrgUserGroup(auth.caller.orgId, groupId);
  if (!group) {
    return errorResponse('not_found', ctx.requestId);
  }

  const formerMembers = ctx.store.directory.userGroupMembers
    .filter((gm) => gm.orgId === auth.caller.orgId && gm.groupId === groupId)
    .map((gm) => gm.userId);
  let removedMembers = 0;
  ctx.store.directory.userGroupMembers = ctx.store.directory.userGroupMembers.filter((gm) => {
    if (gm.orgId === auth.caller.orgId && gm.groupId === groupId) {
      removedMembers += 1;
      return false;
    }
    return true;
  });
  ctx.store.directory.userGroups.delete(groupId);
  for (let i = 0; i < removedMembers; i += 1) {
    ctx.store.audit(auth.caller.orgId, 'permission.revoked', 'user_group', groupId);
  }
  ctx.store.audit(auth.caller.orgId, 'user_group.deleted', 'user_group', groupId);
  for (const userId of formerMembers) {
    publishMembershipRevoked(ctx.store, auth.caller.orgId, userId);
  }

  return noContentResponse(ctx.requestId);
}

export function handleListUserGroupMembers(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const groupId = parseUuid(ctx.params.groupId ?? '');
  if (!groupId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('groupId', 'invalid', 'Use a valid UUID.')],
    });
  }

  // The server parses the page query in the handler, before the service's guest and lookup checks.
  const parsed = parsePageQuery(parseRawQuery(ctx.rawQuery), { strictDecodeKeys: ['limit', 'cursor'] });
  if (!parsed.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: parsed.errors });
  }

  const denied = requireNotGuest(auth.caller, ctx.requestId);
  if (denied) return denied;

  const group = ctx.store.directory.findOrgUserGroup(auth.caller.orgId, groupId);
  if (!group) {
    return errorResponse('not_found', ctx.requestId);
  }

  const entries: DirectoryEntryResponse[] = [];
  for (const gm of ctx.store.directory.userGroupMembers) {
    if (gm.orgId !== auth.caller.orgId || gm.groupId !== groupId) continue;
    const entry = buildDirectoryEntry(ctx.store, auth.caller, gm.userId);
    if (entry && entry.role !== 'guest') {
      entries.push(entry);
    }
  }

  return jsonResponse(paginate(entries, (e) => e.id, parsed.page), 200, ctx.requestId);
}

export async function handleAddUserGroupMember(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId);
  }

  const groupId = parseUuid(ctx.params.groupId ?? '');
  if (!groupId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('groupId', 'invalid', 'Use a valid UUID.')],
    });
  }

  const shapeErrors = collectUnknownFields(obj, ADD_MEMBER_KEYS);
  if (!('userId' in obj)) {
    shapeErrors.push(fieldError('/userId', 'required', 'userId is required.'));
  } else if (typeof obj.userId !== 'string') {
    shapeErrors.push(fieldError('/userId', 'invalid_type', 'userId must be a string.'));
  }
  if (shapeErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  const denied = requireOrgAdmin(auth.caller, ctx.requestId);
  if (denied) return denied;

  const group = ctx.store.directory.findOrgUserGroup(auth.caller.orgId, groupId);
  if (!group) {
    return errorResponse('not_found', ctx.requestId);
  }

  const userId = parseUuid(obj.userId as string);
  if (!userId || !isEligibleTeamMember(ctx.store, auth.caller.orgId, userId)) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [
        fieldError('/userId', 'invalid', 'User must be an active or invited non-guest member of this organization.'),
      ],
    });
  }

  const duplicate = ctx.store.directory.userGroupMembers.some(
    (gm) => gm.orgId === auth.caller.orgId && gm.groupId === groupId && gm.userId === userId
  );
  if (duplicate) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'This person is already a member of the group.',
    });
  }

  ctx.store.directory.userGroupMembers.push({
    id: randomUuid(),
    orgId: auth.caller.orgId,
    groupId,
    userId,
    createdAt: ctx.store.nowIso(),
  });
  ctx.store.audit(auth.caller.orgId, 'permission.granted', 'user_group', groupId);
  ctx.store.audit(auth.caller.orgId, 'user_group.member_added', 'user_group', groupId);

  const entry = buildDirectoryEntry(ctx.store, auth.caller, userId, { includeInvited: true });
  return jsonResponse(entry, 201, ctx.requestId);
}

export function handleRemoveUserGroupMember(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const groupId = parseUuid(ctx.params.groupId ?? '');
  if (!groupId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('groupId', 'invalid', 'Use a valid UUID.')],
    });
  }
  const userId = parseUuid(ctx.params.userId ?? '');
  if (!userId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('userId', 'invalid', 'Use a valid UUID.')],
    });
  }

  const denied = requireOrgAdmin(auth.caller, ctx.requestId);
  if (denied) return denied;

  const group = ctx.store.directory.findOrgUserGroup(auth.caller.orgId, groupId);
  if (!group) {
    return errorResponse('not_found', ctx.requestId);
  }

  const index = ctx.store.directory.userGroupMembers.findIndex(
    (gm) => gm.orgId === auth.caller.orgId && gm.groupId === groupId && gm.userId === userId
  );
  if (index === -1) {
    return errorResponse('not_found', ctx.requestId);
  }

  ctx.store.directory.userGroupMembers.splice(index, 1);
  ctx.store.audit(auth.caller.orgId, 'permission.revoked', 'user_group', groupId);
  ctx.store.audit(auth.caller.orgId, 'user_group.member_removed', 'user_group', groupId);
  publishMembershipRevoked(ctx.store, auth.caller.orgId, userId);

  return noContentResponse(ctx.requestId);
}
