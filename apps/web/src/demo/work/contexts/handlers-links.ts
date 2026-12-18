import { parseUuid } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import type { DemoStore, TeamRecord } from '../../store';
import {
  type PersistedLink,
  type Res,
  type SchemaOf,
  type WorkRequestAuth,
  fail,
  getExtras,
  invalidField,
  linkMapKey,
  ok,
  openWork,
  parseExpectedVersionQuery,
  parsePageParams,
  pageBounds,
  parseUuidField,
  readIdempotencyKey,
  readObject,
  replayReceipt,
  respond,
  respondNoContent,
  saveReceipt,
  sendFail,
  uuidv7,
  validateExpectedVersion,
  validateText,
} from './common';
import {
  activeLinksForContext,
  activeParticipantsForLink,
  canManageContext,
  checkContextAccess,
  countOpenItems,
  findLink,
  isAdmin,
  resolveContactAndMyRole,
  syncTeamLinkMirror,
  teamLinkView,
  teamMatchesFocus,
  verifyActiveTeamMembers,
} from './access';
import {
  validateCreateTeamLink,
  validateUpdateTeamLink,
} from './validate';

type Kind = 'project' | 'product';

function kindSegment(kind: Kind): string {
  return kind === 'project' ? 'projects' : 'products';
}

function teamInOrg(store: DemoStore, orgId: string, teamId: string): TeamRecord | undefined {
  const team = store.teams.get(teamId);
  return team && team.orgId === orgId ? team : undefined;
}

function validateParticipants(
  contactRaw: string,
  rawParticipants: readonly { userId: string; roleLabel: string }[]
): Res<{ contactId: string; participants: { userId: string; roleLabel: string }[] }> {
  const contact = parseUuidField(contactRaw, '/contactId');
  if (!contact.ok) return contact;
  if (rawParticipants.length === 0 || rawParticipants.length > 500) {
    return invalidField('/participants');
  }
  const seen = new Set<string>();
  const out: { userId: string; roleLabel: string }[] = [];
  for (const entry of rawParticipants) {
    const userId = parseUuid(entry.userId);
    if (!userId) return invalidField('/participants');
    if (seen.has(userId)) return invalidField('/participants');
    seen.add(userId);
    const role = validateText(entry.roleLabel, 60, '/participants');
    if (!role.ok) return role;
    out.push({ userId, roleLabel: role.value });
  }
  if (!seen.has(contact.value)) return invalidField('/contactId');
  out.sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
  return ok({ contactId: contact.value, participants: out });
}

function applyParticipants(
  store: DemoStore,
  orgId: string,
  teamId: string,
  input: readonly { userId: string; roleLabel: string }[]
): boolean {
  return verifyActiveTeamMembers(store, orgId, teamId, input);
}

export function linkTeamInTransaction(
  auth: WorkRequestAuth,
  kind: Kind,
  contextId: string,
  input: SchemaOf<'CreateTeamLink'>
): Res<PersistedLink> {
  const { caller, state, acl, store } = auth;
  const access = checkContextAccess(state, store, caller, acl, kind, contextId, true);
  if (!access.ok) return access;
  const teamId = parseUuidField(input.teamId, '/teamId');
  if (!teamId.ok) return teamId;
  const responsibility = validateText(input.responsibility, 96, '/responsibility');
  if (!responsibility.ok) return responsibility;
  const parsed = validateParticipants(input.contactId, input.participants);
  if (!parsed.ok) return parsed;
  const team = teamInOrg(store, caller.orgId, teamId.value);
  if (!team) return fail('not_found');
  if (!applyParticipants(store, caller.orgId, teamId.value, parsed.value.participants)) {
    return invalidField('/participants');
  }
  const mapKey = linkMapKey(kind, contextId, teamId.value);
  if (getExtras(state).links.has(mapKey)) return fail('conflict');

  const link: PersistedLink = {
    id: uuidv7(),
    kind,
    contextId,
    teamId: teamId.value,
    responsibility: responsibility.value,
    contactId: parsed.value.contactId,
    participants: parsed.value.participants.map((p) => ({
      id: uuidv7(),
      userId: p.userId,
      roleLabel: p.roleLabel,
    })),
    version: 1,
  };
  getExtras(state).links.set(mapKey, link);
  syncTeamLinkMirror(state, store, caller, acl, link, kind, contextId, teamId.value);
  store.audit(caller.orgId, 'work.team_linked', 'work_team_link', link.id, {
    contextType: kind,
    contextId,
    teamId: teamId.value,
    version: 1,
  });
  return ok(link);
}

function linkTeam(
  auth: WorkRequestAuth,
  kind: Kind,
  contextId: string,
  key: string,
  input: SchemaOf<'CreateTeamLink'>
): Res<SchemaOf<'TeamLink'>> {
  const { caller, state, acl, store } = auth;
  const route = `/${kindSegment(kind)}/${contextId}/teams`;
  const replay = replayReceipt<SchemaOf<'TeamLink'>>(
    state,
    caller.userId,
    route,
    key,
    input
  );
  if (replay.status === 'conflict') return fail('conflict');
  if (replay.status === 'match') {
    const access = checkContextAccess(state, store, caller, acl, kind, contextId, false);
    if (!access.ok) return access;
    if (!teamInOrg(store, caller.orgId, replay.value.teamId)) return fail('not_found');
    return ok(replay.value);
  }

  const linked = linkTeamInTransaction(auth, kind, contextId, input);
  if (!linked.ok) return linked;
  const result = teamLinkView(state, store, caller, acl, linked.value);
  saveReceipt(state, caller.userId, route, key, input, result);
  return ok(result);
}

function updateTeamLink(
  auth: WorkRequestAuth,
  kind: Kind,
  contextId: string,
  teamIdRaw: string,
  input: SchemaOf<'UpdateTeamLink'>
): Res<SchemaOf<'TeamLink'>> {
  const { caller, state, acl, store } = auth;
  const teamId = parseUuidField(teamIdRaw, '/teamId');
  if (!teamId.ok) return teamId;
  const access = checkContextAccess(state, store, caller, acl, kind, contextId, true);
  if (!access.ok) return access;
  const bodyTeamId = input.teamId ?? null;
  if (bodyTeamId !== null) {
    const parsedTeam = parseUuidField(bodyTeamId, '/teamId');
    if (!parsedTeam.ok) return parsedTeam;
    if (parsedTeam.value !== teamId.value) return invalidField('/teamId');
  }
  const expectedVersion = validateExpectedVersion(input.expectedVersion, '/expectedVersion');
  if (!expectedVersion.ok) return expectedVersion;
  const responsibility = validateText(input.responsibility, 96, '/responsibility');
  if (!responsibility.ok) return responsibility;
  const parsed = validateParticipants(input.contactId, input.participants);
  if (!parsed.ok) return parsed;
  if (!teamInOrg(store, caller.orgId, teamId.value)) return fail('not_found');
  const link = findLink(state, kind, contextId, teamId.value);
  if (!link) return fail('not_found');
  if (link.version !== expectedVersion.value) return fail('conflict');
  if (!applyParticipants(store, caller.orgId, teamId.value, parsed.value.participants)) {
    return invalidField('/participants');
  }

  const updated: PersistedLink = {
    ...link,
    responsibility: responsibility.value,
    contactId: parsed.value.contactId,
    participants: parsed.value.participants.map((p) => ({
      id: uuidv7(),
      userId: p.userId,
      roleLabel: p.roleLabel,
    })),
    version: link.version + 1,
  };
  getExtras(state).links.set(linkMapKey(kind, contextId, teamId.value), updated);
  syncTeamLinkMirror(state, store, caller, acl, updated, kind, contextId, teamId.value);
  store.audit(caller.orgId, 'work.team_participation_updated', 'work_team_link', updated.id, {
    contextType: kind,
    contextId,
    teamId: teamId.value,
    version: updated.version,
  });
  return ok(teamLinkView(state, store, caller, acl, updated));
}

function unlinkTeam(
  auth: WorkRequestAuth,
  kind: Kind,
  contextId: string,
  teamIdRaw: string,
  expectedRaw: number | undefined
): Res<void> {
  const { caller, state, acl, store } = auth;
  const expectedVersion = validateExpectedVersion(expectedRaw, 'expectedVersion');
  if (!expectedVersion.ok) return expectedVersion;
  const teamId = parseUuidField(teamIdRaw, '/teamId');
  if (!teamId.ok) return teamId;
  const access = checkContextAccess(state, store, caller, acl, kind, contextId, true);
  if (!access.ok) return access;
  const link = findLink(state, kind, contextId, teamId.value);
  if (!link) return fail('not_found');
  if (link.version !== expectedVersion.value) return fail('conflict');
  getExtras(state).links.delete(linkMapKey(kind, contextId, teamId.value));
  syncTeamLinkMirror(state, store, caller, acl, null, kind, contextId, teamId.value);
  store.audit(caller.orgId, 'work.team_unlinked', 'work_team_link', link.id, {
    contextType: kind,
    contextId,
    teamId: teamId.value,
    version: link.version + 1,
  });
  return ok(undefined);
}

function rosterRowFromLink(
  auth: WorkRequestAuth,
  kind: Kind,
  contextId: string,
  link: PersistedLink
): SchemaOf<'TeamRosterRow'> | null {
  const { caller, state, acl, store } = auth;
  const team = teamInOrg(store, caller.orgId, link.teamId);
  if (!team) return null;
  const participants = activeParticipantsForLink(
    store,
    caller.orgId,
    link.teamId,
    link.participants
  );
  const contact = resolveContactAndMyRole(link.contactId, caller.userId, participants);
  return {
    id: link.id,
    teamId: link.teamId,
    teamName: team.name,
    teamHandle: team.handle,
    isLinked: true,
    responsibility: link.responsibility,
    contactId: contact.contactId,
    hasMissingContact: contact.hasMissingContact,
    participants,
    myRoleLabel: contact.myRoleLabel,
    openCount: countOpenItems(state, caller, acl, link.teamId, {
      kind,
      id: contextId,
    }),
    version: link.version,
    canManageParticipation: canManageContext(state, store, caller, acl, kind, contextId),
    canManageMembers: isAdmin(caller) || team.leadId === caller.userId,
  };
}

function listTeamLinks(
  auth: WorkRequestAuth,
  kind: Kind,
  contextId: string,
  query: { source?: string; limit?: number; cursor?: string }
): Res<{ data: SchemaOf<'TeamRosterRow'>[]; nextCursor: string | null }> {
  const { caller, state, acl, store } = auth;
  const source = query.source === undefined || query.source === 'linked'
    ? false
    : query.source === 'workOnly'
      ? true
      : null;
  if (source === null) return invalidField('source');
  const bounds = pageBounds(query);
  if (!bounds.ok) return bounds;
  const access = checkContextAccess(state, store, caller, acl, kind, contextId, false);
  if (!access.ok) return access;
  const canManageParticipation = canManageContext(
    state,
    store,
    caller,
    acl,
    kind,
    contextId
  );

  if (source) {
    const teams = [...store.teams.values()]
      .filter((team) => team.orgId === caller.orgId && team.id > bounds.value.cursor)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const rows: SchemaOf<'TeamRosterRow'>[] = [];
    for (const team of teams) {
      if (findLink(state, kind, contextId, team.id)) continue;
      if (!teamMatchesFocus(state, acl, team.id, { kind, id: contextId })) continue;
      rows.push({
        id: null,
        teamId: team.id,
        teamName: team.name,
        teamHandle: team.handle,
        isLinked: false,
        responsibility: '',
        contactId: null,
        hasMissingContact: false,
        participants: [],
        myRoleLabel: null,
        openCount: countOpenItems(state, caller, acl, team.id, {
          kind,
          id: contextId,
        }),
        version: null,
        canManageParticipation,
        canManageMembers: isAdmin(caller) || team.leadId === caller.userId,
      });
    }
    const hasMore = rows.length > bounds.value.limit;
    const data = rows.slice(0, bounds.value.limit);
    const nextCursor =
      hasMore && data.length > 0 ? data[data.length - 1].teamId : null;
    return ok({ data, nextCursor });
  }

  const links = activeLinksForContext(state, kind, contextId).filter(
    (link) =>
      teamInOrg(store, caller.orgId, link.teamId) !== undefined &&
      link.id > bounds.value.cursor
  );
  const hasMore = links.length > bounds.value.limit;
  const data = links
    .slice(0, bounds.value.limit)
    .map((link) => rosterRowFromLink(auth, kind, contextId, link))
    .filter((row): row is SchemaOf<'TeamRosterRow'> => row !== null);
  const nextCursor = hasMore && data.length > 0 ? data[data.length - 1].id ?? null : null;
  return ok({ data, nextCursor });
}

function contextPathId(ctx: RequestContext, kind: Kind): Res<string> {
  const raw = ctx.params[kind === 'project' ? 'projectId' : 'productId'] ?? '';
  return parseUuidField(raw, kind === 'project' ? 'projectId' : 'productId');
}

async function handleListContextTeams(
  ctx: RequestContext,
  kind: Kind
): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const contextId = contextPathId(ctx, kind);
  if (!contextId.ok) return sendFail(ctx, contextId);
  const query = parsePageParams(ctx, 'roster');
  if (!query.ok) return sendFail(ctx, query);
  return respond(ctx, listTeamLinks(auth, kind, contextId.value, query.value));
}

async function handleLinkContextTeam(
  ctx: RequestContext,
  kind: Kind
): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const raw = await readObject(ctx);
  if (!raw.ok) return sendFail(ctx, raw);
  const input = validateCreateTeamLink(raw.value);
  if (!input.ok) return sendFail(ctx, input);
  const contextId = contextPathId(ctx, kind);
  if (!contextId.ok) return sendFail(ctx, contextId);
  const key = readIdempotencyKey(ctx);
  if (!key.ok) return sendFail(ctx, key);
  return respond(ctx, linkTeam(auth, kind, contextId.value, key.value, input.value), 201);
}

async function handleUpdateContextTeam(
  ctx: RequestContext,
  kind: Kind
): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const raw = await readObject(ctx);
  if (!raw.ok) return sendFail(ctx, raw);
  const input = validateUpdateTeamLink(raw.value);
  if (!input.ok) return sendFail(ctx, input);
  const contextId = contextPathId(ctx, kind);
  if (!contextId.ok) return sendFail(ctx, contextId);
  const teamId = parseUuidField(ctx.params.teamId ?? '', 'teamId');
  if (!teamId.ok) return sendFail(ctx, teamId);
  return respond(
    ctx,
    updateTeamLink(auth, kind, contextId.value, teamId.value, input.value)
  );
}

async function handleUnlinkContextTeam(
  ctx: RequestContext,
  kind: Kind
): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const contextId = contextPathId(ctx, kind);
  if (!contextId.ok) return sendFail(ctx, contextId);
  const teamId = parseUuidField(ctx.params.teamId ?? '', 'teamId');
  if (!teamId.ok) return sendFail(ctx, teamId);
  const expected = parseExpectedVersionQuery(ctx);
  if (!expected.ok) return sendFail(ctx, expected);
  return respondNoContent(
    ctx,
    unlinkTeam(auth, kind, contextId.value, teamId.value, expected.value)
  );
}

export function handleListProjectTeams(ctx: RequestContext): Promise<Response> {
  return handleListContextTeams(ctx, 'project');
}
export function handleLinkProjectTeam(ctx: RequestContext): Promise<Response> {
  return handleLinkContextTeam(ctx, 'project');
}
export function handleUpdateProjectTeam(ctx: RequestContext): Promise<Response> {
  return handleUpdateContextTeam(ctx, 'project');
}
export function handleUnlinkProjectTeam(ctx: RequestContext): Promise<Response> {
  return handleUnlinkContextTeam(ctx, 'project');
}
export function handleListProductTeams(ctx: RequestContext): Promise<Response> {
  return handleListContextTeams(ctx, 'product');
}
export function handleLinkProductTeam(ctx: RequestContext): Promise<Response> {
  return handleLinkContextTeam(ctx, 'product');
}
export function handleUpdateProductTeam(ctx: RequestContext): Promise<Response> {
  return handleUpdateContextTeam(ctx, 'product');
}
export function handleUnlinkProductTeam(ctx: RequestContext): Promise<Response> {
  return handleUnlinkContextTeam(ctx, 'product');
}
