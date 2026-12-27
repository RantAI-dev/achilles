import type { components } from '../../api/schema.gen';
import { publishMembershipRevoked, publishSpaceMemberRemoved, spaceAccessLevels } from '../accessRevokedEvents';
import {
  collectUnknownFields,
  errorResponse,
  fieldError,
  jsonResponse,
  noContentResponse,
  paginate,
  parsePageQuery,
  parseRawQuery,
  parseUuid,
  readJsonObject,
} from '../http';
import { computeMembershipStatus, type DemoStore, type TeamMemberRecord, type TeamRecord } from '../store';
import { detachTeamWork } from '../work/teamDelete';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import {
  createTeamEligibilityErrors,
  DEFAULT_SPACE_MESSAGE,
  isEligibleTeamMember,
  validateCreateTeamPure,
  validateCreateTeamShape,
  validatePatchTeamFields,
  validatePatchTeamShape,
} from './teamsValidate';
import { removeTeamCalendarEvents } from './calendarTeamRemoval';
import { stableJsonString } from '../chatStoreCards';
import { IDEMPOTENCY_KEY_MESSAGE, readOptionalIdempotencyKey } from './idempotencyKey';
import { randomUuid } from '../../lib/randomUuid';
import { detachTeamSpaces, provisionTeamSpace } from '../workspaceTeamSpaces';

type TeamResponse = components['schemas']['TeamResponse'];
type TeamMemberResponse = components['schemas']['TeamMemberResponse'];

const ADD_MEMBER_KEYS = new Set(['userId']);

function requireNotGuest(caller: CallerContext, requestId: string): Response | null {
  return caller.role === 'guest' ? errorResponse('permission_denied', requestId) : null;
}

function isOrgAdmin(caller: CallerContext): boolean {
  return caller.role === 'owner' || caller.role === 'admin';
}

function activeTeamMembers(store: DemoStore, orgId: string, teamId: string): TeamMemberRecord[] {
  return store.teamMembers.filter((tm) => {
    if (tm.orgId !== orgId || tm.teamId !== teamId) return false;
    const membership = store.findMembership(orgId, tm.userId);
    const user = store.users.get(tm.userId);
    return membership !== undefined && user !== undefined && computeMembershipStatus(user, membership) !== 'deactivated';
  });
}

function toTeamResponse(store: DemoStore, team: TeamRecord): TeamResponse {
  return {
    id: team.id,
    handle: team.handle,
    name: team.name,
    description: team.description,
    leadId: team.leadId,
    autoSpace: team.autoSpace,
    defaultSpaceId: team.defaultSpaceId,
    memberCount: activeTeamMembers(store, team.orgId, team.id).length,
    createdAt: team.createdAt,
    updatedAt: team.updatedAt,
  };
}

function toTeamMemberResponse(store: DemoStore, team: TeamRecord, tm: TeamMemberRecord): TeamMemberResponse | null {
  const user = store.users.get(tm.userId);
  if (!user) return null;
  return {
    userId: user.id,
    displayName: user.displayName,
    email: user.email,
    isLead: user.id === team.leadId,
    addedAt: tm.addedAt,
  };
}

function findOrgTeam(store: DemoStore, orgId: string, teamId: string): TeamRecord | undefined {
  const team = store.teams.get(teamId);
  return team && team.orgId === orgId ? team : undefined;
}

export function handleListTeams(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const denied = requireNotGuest(auth.caller, ctx.requestId);
  if (denied) return denied;

  const parsed = parsePageQuery(parseRawQuery(ctx.rawQuery));
  if (!parsed.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: parsed.errors });
  }

  const orgTeams = [...ctx.store.teams.values()]
    .filter((t) => t.orgId === auth.caller.orgId)
    .map((t) => toTeamResponse(ctx.store, t));

  return jsonResponse(paginate(orgTeams, (t) => t.id, parsed.page), 200, ctx.requestId);
}

export function handleGetTeam(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  // The server parses the path id in the handler, before the service's guest check (teams.rs:260).
  const teamId = parseUuid(ctx.params.teamId ?? '');
  if (!teamId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('teamId', 'invalid', 'Use a valid UUID.')],
    });
  }

  const denied = requireNotGuest(auth.caller, ctx.requestId);
  if (denied) return denied;

  const team = findOrgTeam(ctx.store, auth.caller.orgId, teamId);
  if (!team) {
    return errorResponse('not_found', ctx.requestId);
  }
  return jsonResponse(toTeamResponse(ctx.store, team), 200, ctx.requestId);
}

export async function handleCreateTeam(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId);
  }

  const shapeErrors = validateCreateTeamShape(obj);
  if (shapeErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  if (auth.caller.role === 'guest' || !isOrgAdmin(auth.caller)) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  // The body's own rules first; when they refuse, the parsed ids are still judged for
  // eligibility so every 400 arrives together. A completed create under a valid key then
  // replays (or conflicts) before eligibility and the handle check run again.
  const pure = validateCreateTeamPure(obj);
  const idempotencyKey = readOptionalIdempotencyKey(ctx.init.headers);
  const pureErrors = pure.ok ? [] : [...pure.errors];
  if (idempotencyKey.status === 'invalid') {
    pureErrors.push(fieldError('Idempotency-Key', 'invalid', IDEMPOTENCY_KEY_MESSAGE));
  }
  if (pureErrors.length > 0 || !pure.ok) {
    const leadId = pure.ok ? pure.value.leadId : pure.leadId;
    const memberIds = pure.ok ? pure.value.memberIds : pure.memberIds;
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [...pureErrors, ...createTeamEligibilityErrors(ctx.store, auth.caller.orgId, leadId, memberIds)],
    });
  }
  const domain = pure.value;

  let canonicalBody: string | null = null;
  if (idempotencyKey.status === 'valid') {
    const roster = [...new Set([domain.leadId, ...domain.memberIds])].sort();
    canonicalBody = stableJsonString([
      'team_create', 1, domain.handle, domain.name, domain.description, domain.leadId, roster, domain.autoSpace,
    ]);
    const hit = ctx.store.idempotency.lookup(
      auth.caller.orgId, auth.caller.userId, 'team_create', idempotencyKey.key, canonicalBody, ctx.store.nowMs()
    );
    if (hit.kind === 'mismatch') {
      return errorResponse('conflict', ctx.requestId, {
        message: 'Idempotency-Key was already used for a different request.',
      });
    }
    if (hit.kind === 'replay') {
      const existing = ctx.store.teams.get(hit.resourceId);
      if (!existing || existing.orgId !== auth.caller.orgId) {
        return errorResponse('not_found', ctx.requestId);
      }
      return jsonResponse(toTeamResponse(ctx.store, existing), 201, ctx.requestId);
    }
  }

  const eligibilityErrors = createTeamEligibilityErrors(
    ctx.store, auth.caller.orgId, domain.leadId, domain.memberIds
  );
  if (eligibilityErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: eligibilityErrors });
  }

  const handleTaken = [...ctx.store.teams.values()].some(
    (t) => t.orgId === auth.caller.orgId && t.handle === domain.handle
  );
  if (handleTaken) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'This handle is already taken in this organization.',
    });
  }

  const teamId = randomUuid();
  const now = ctx.store.nowIso();
  const team: TeamRecord = {
    id: teamId,
    orgId: auth.caller.orgId,
    handle: domain.handle,
    name: domain.name,
    description: domain.description,
    leadId: domain.leadId,
    autoSpace: domain.autoSpace,
    defaultSpaceId: null,
    createdAt: now,
    updatedAt: now,
  };
  ctx.store.teams.set(teamId, team);

  const seen = new Set<string>([domain.leadId]);
  const roster = [
    domain.leadId,
    ...domain.memberIds.filter((id) => (seen.has(id) ? false : (seen.add(id), true))),
  ];
  for (const userId of roster) {
    ctx.store.teamMembers.push({
      id: randomUuid(),
      orgId: auth.caller.orgId,
      teamId,
      userId,
      addedAt: now,
    });
  }

  if (team.autoSpace) provisionTeamSpace(ctx.store, team);
  ctx.store.audit(auth.caller.orgId, 'permission.granted', 'team', teamId);
  ctx.store.audit(auth.caller.orgId, 'team.created', 'team', teamId);
  if (idempotencyKey.status === 'valid' && canonicalBody !== null) {
    ctx.store.idempotency.record(
      auth.caller.orgId, auth.caller.userId, 'team_create', idempotencyKey.key, canonicalBody, teamId, ctx.store.nowMs()
    );
  }

  return jsonResponse(toTeamResponse(ctx.store, team), 201, ctx.requestId);
}

export async function handleUpdateTeam(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId);
  }

  // Serde rejects unknown fields and wrong types before the handler runs; the null and value
  // checks stay behind the permission and existence checks, like `TeamService::update`.
  const shapeErrors = validatePatchTeamShape(obj);
  if (shapeErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  const teamId = parseUuid(ctx.params.teamId ?? '');
  if (!teamId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('teamId', 'invalid', 'Use a valid UUID.')],
    });
  }

  const denied = requireNotGuest(auth.caller, ctx.requestId);
  if (denied) return denied;

  const team = findOrgTeam(ctx.store, auth.caller.orgId, teamId);
  if (!team) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (!isOrgAdmin(auth.caller)) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const fields = validatePatchTeamFields(ctx.store, auth.caller.orgId, obj);
  if (!fields.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: fields.errors });
  }

  const finalHandle = fields.handle ?? team.handle;
  const finalName = fields.name ?? team.name;
  const finalDescription = fields.description ?? team.description;
  const finalLeadId = fields.leadId ?? team.leadId;
  const finalAutoSpace = fields.autoSpace ?? team.autoSpace;
  const finalDefaultSpaceId =
    fields.defaultSpaceId !== undefined ? fields.defaultSpaceId : team.defaultSpaceId;

  // Same rules as the server: clearing while the team keeps an automatic Space is
  // refused, and only a company Space or this team's Space may be linked. Every
  // other Space gets the one message, so a hidden Space is never revealed.
  if (fields.defaultSpaceId === null && finalAutoSpace) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [
        fieldError(
          '/defaultSpaceId',
          'invalid',
          'The default Space cannot be cleared while the team gets an automatic Space.'
        ),
      ],
    });
  }
  if (typeof fields.defaultSpaceId === 'string') {
    const space = ctx.store.workspace.spaces.get(fields.defaultSpaceId);
    const allowed =
      space !== undefined &&
      space.orgId === auth.caller.orgId &&
      (space.visibility === 'company' ||
        (space.visibility === 'team' && space.teamId === team.id));
    if (!allowed) {
      return errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('/defaultSpaceId', 'invalid', DEFAULT_SPACE_MESSAGE)],
      });
    }
  }

  const changed =
    finalHandle !== team.handle ||
    finalName !== team.name ||
    finalDescription !== team.description ||
    finalLeadId !== team.leadId ||
    finalAutoSpace !== team.autoSpace ||
    finalDefaultSpaceId !== team.defaultSpaceId;

  if (!changed) {
    return jsonResponse(toTeamResponse(ctx.store, team), 200, ctx.requestId);
  }

  if (finalHandle !== team.handle) {
    const taken = [...ctx.store.teams.values()].some(
      (t) => t.orgId === auth.caller.orgId && t.id !== team.id && t.handle === finalHandle
    );
    if (taken) {
      return errorResponse('conflict', ctx.requestId, {
        message: 'This handle is already taken in this organization.',
      });
    }
  }

  const oldLeadId = team.leadId;
  // The former lead's level on this team's Spaces, before the lead moves: replacing the
  // lead demotes them wherever no other manager standing keeps them there.
  const teamSpaceLevelsBefore =
    finalLeadId !== oldLeadId
      ? [...ctx.store.workspace.spaces.values()]
          .filter((s) => s.orgId === auth.caller.orgId && s.visibility === 'team' && s.teamId === team.id)
          .map((s) => ({
            spaceId: s.id,
            level: spaceAccessLevels(ctx.store, auth.caller.orgId, s.id).get(oldLeadId) ?? 0,
          }))
      : [];
  const oldHandle = team.handle;
  const oldName = team.name;
  const oldDescription = team.description;
  const oldAutoSpace = team.autoSpace;
  const oldDefaultSpaceId = team.defaultSpaceId;
  const now = ctx.store.nowIso();
  team.handle = finalHandle;
  team.name = finalName;
  team.description = finalDescription;
  team.leadId = finalLeadId;
  // Turning autoSpace on gives the team its Space when it has none after this call;
  // an id linked in the same call (or already linked) is kept instead.
  const turnedOn = finalAutoSpace && !team.autoSpace;
  team.autoSpace = finalAutoSpace;
  team.defaultSpaceId = finalDefaultSpaceId;
  team.updatedAt = now;
  // Linking or clearing moves the old and new Space's updatedAt, as on the server.
  if (finalDefaultSpaceId !== oldDefaultSpaceId) {
    for (const spaceId of [oldDefaultSpaceId, finalDefaultSpaceId]) {
      const space = spaceId ? ctx.store.workspace.spaces.get(spaceId) : undefined;
      if (space && space.orgId === auth.caller.orgId) space.updatedAt = now;
    }
  }
  if (turnedOn && finalDefaultSpaceId === null) provisionTeamSpace(ctx.store, team);

  if (finalLeadId !== oldLeadId) {
    const alreadyMember = ctx.store.teamMembers.some(
      (tm) => tm.orgId === auth.caller.orgId && tm.teamId === team.id && tm.userId === finalLeadId
    );
    if (!alreadyMember) {
      ctx.store.teamMembers.push({
        id: randomUuid(),
        orgId: auth.caller.orgId,
        teamId: team.id,
        userId: finalLeadId,
        addedAt: now,
      });
    }
    ctx.store.audit(auth.caller.orgId, 'permission.revoked', 'team', team.id);
    ctx.store.audit(auth.caller.orgId, 'permission.granted', 'team', team.id);
    // As the server's deleted lead tuple frames the former lead, frame them on each of the
    // team's Spaces where losing the lead drops their effective role.
    for (const { spaceId, level } of teamSpaceLevelsBefore) {
      const after = spaceAccessLevels(ctx.store, auth.caller.orgId, spaceId).get(oldLeadId) ?? 0;
      if (after < level) publishSpaceMemberRemoved(ctx.store, auth.caller.orgId, spaceId, oldLeadId);
    }
  }
  // The audit names the changed fields, as on the server (`team.updated`).
  ctx.store.audit(auth.caller.orgId, 'team.updated', 'team', team.id, {
    fields: [
      ...(finalHandle !== oldHandle ? ['handle'] : []),
      ...(finalName !== oldName ? ['name'] : []),
      ...(finalDescription !== oldDescription ? ['description'] : []),
      ...(finalLeadId !== oldLeadId ? ['leadId'] : []),
      ...(finalAutoSpace !== oldAutoSpace ? ['autoSpace'] : []),
      ...(team.defaultSpaceId !== oldDefaultSpaceId ? ['defaultSpaceId'] : []),
    ],
  });

  return jsonResponse(toTeamResponse(ctx.store, team), 200, ctx.requestId);
}

export function handleDeleteTeam(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const teamId = parseUuid(ctx.params.teamId ?? '');
  if (!teamId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('teamId', 'invalid', 'Use a valid UUID.')],
    });
  }

  const denied = requireNotGuest(auth.caller, ctx.requestId);
  if (denied) return denied;

  const team = findOrgTeam(ctx.store, auth.caller.orgId, teamId);
  if (!team) return errorResponse('not_found', ctx.requestId);
  if (!isOrgAdmin(auth.caller)) return errorResponse('permission_denied', ctx.requestId);
  const workDetach = detachTeamWork(ctx.store, auth.caller.orgId, teamId, auth.caller.userId);
  if (!workDetach.ok) return errorResponse(workDetach.code, ctx.requestId);

  const formerMembers = ctx.store.teamMembers
    .filter((tm) => tm.orgId === auth.caller.orgId && tm.teamId === teamId)
    .map((tm) => tm.userId);
  const leadId = team.leadId;
  removeTeamCalendarEvents(ctx.store, auth.caller.orgId, teamId, () => {
    detachTeamSpaces(ctx.store, auth.caller.orgId, teamId, team.defaultSpaceId, leadId, auth.caller.userId);
    ctx.store.teams.delete(teamId);
    ctx.store.teamMembers = ctx.store.teamMembers.filter((tm) => tm.teamId !== teamId);
  });
  ctx.store.audit(auth.caller.orgId, 'permission.revoked', 'team', teamId);
  ctx.store.audit(auth.caller.orgId, 'team.deleted', 'team', teamId);
  for (const userId of formerMembers) {
    publishMembershipRevoked(ctx.store, auth.caller.orgId, userId);
  }

  return noContentResponse(ctx.requestId);
}

export function handleListTeamMembers(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const teamId = parseUuid(ctx.params.teamId ?? '');
  if (!teamId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('teamId', 'invalid', 'Use a valid UUID.')],
    });
  }

  const denied = requireNotGuest(auth.caller, ctx.requestId);
  if (denied) return denied;

  const team = findOrgTeam(ctx.store, auth.caller.orgId, teamId);
  if (!team) {
    return errorResponse('not_found', ctx.requestId);
  }

  const parsed = parsePageQuery(parseRawQuery(ctx.rawQuery));
  if (!parsed.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: parsed.errors });
  }

  const members = activeTeamMembers(ctx.store, auth.caller.orgId, teamId)
    .map((tm) => toTeamMemberResponse(ctx.store, team, tm))
    .filter((m): m is TeamMemberResponse => m !== null);

  return jsonResponse(paginate(members, (m) => m.userId, parsed.page), 200, ctx.requestId);
}

export async function handleAddTeamMember(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const teamId = parseUuid(ctx.params.teamId ?? '');
  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId);
  }
  if (!teamId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('teamId', 'invalid', 'Use a valid UUID.')],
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

  const denied = requireNotGuest(auth.caller, ctx.requestId);
  if (denied) return denied;

  const team = findOrgTeam(ctx.store, auth.caller.orgId, teamId);
  if (!team) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (!isOrgAdmin(auth.caller) && team.leadId !== auth.caller.userId) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const userId = parseUuid(obj.userId as string);
  if (!userId || !isEligibleTeamMember(ctx.store, auth.caller.orgId, userId)) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [
        fieldError('/userId', 'invalid', 'User must be an active or invited non-guest member of this organization.'),
      ],
    });
  }

  const duplicate = ctx.store.teamMembers.some(
    (tm) => tm.orgId === auth.caller.orgId && tm.teamId === teamId && tm.userId === userId
  );
  if (duplicate) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'This person is already a member of the team.',
    });
  }

  const tm: TeamMemberRecord = {
    id: randomUuid(),
    orgId: auth.caller.orgId,
    teamId,
    userId,
    addedAt: ctx.store.nowIso(),
  };
  ctx.store.teamMembers.push(tm);
  ctx.store.audit(auth.caller.orgId, 'permission.granted', 'team', teamId);
  ctx.store.audit(auth.caller.orgId, 'team.member_added', 'team', teamId);

  return jsonResponse(toTeamMemberResponse(ctx.store, team, tm), 201, ctx.requestId);
}

export function handleRemoveTeamMember(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  // Both path ids are parsed in the handler, before the service's guest check (teams.rs:440-447).
  const teamId = parseUuid(ctx.params.teamId ?? '');
  if (!teamId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('teamId', 'invalid', 'Use a valid UUID.')],
    });
  }
  const userId = parseUuid(ctx.params.userId ?? '');
  if (!userId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('userId', 'invalid', 'Use a valid UUID.')],
    });
  }

  const denied = requireNotGuest(auth.caller, ctx.requestId);
  if (denied) return denied;

  const team = findOrgTeam(ctx.store, auth.caller.orgId, teamId);
  if (!team) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (!isOrgAdmin(auth.caller) && team.leadId !== auth.caller.userId) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (userId === team.leadId) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'Change the team lead before removing the current lead.',
    });
  }

  const index = ctx.store.teamMembers.findIndex(
    (tm) => tm.orgId === auth.caller.orgId && tm.teamId === teamId && tm.userId === userId
  );
  if (index === -1) {
    return errorResponse('not_found', ctx.requestId);
  }

  ctx.store.teamMembers.splice(index, 1);
  ctx.store.audit(auth.caller.orgId, 'permission.revoked', 'team', teamId);
  ctx.store.audit(auth.caller.orgId, 'team.member_removed', 'team', teamId);
  publishMembershipRevoked(ctx.store, auth.caller.orgId, userId);

  return noContentResponse(ctx.requestId);
}
