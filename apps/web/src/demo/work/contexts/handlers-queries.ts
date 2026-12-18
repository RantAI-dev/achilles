import { trimWhitespace } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import {
  type SchemaOf,
  type WorkRequestAuth,
  decodeNameCursor,
  encodeNameCursor,
  fail,
  getExtras,
  invalidField,
  ok,
  openWork,
  parsePageParams,
  parseUuidField,
  parseWorkTeamsQuery,
  pageBounds,
  readObject,
  respond,
  respondNoContent,
  sendFail,
  validateExpectedVersion,
} from './common';
import {
  activeParticipantsForLink,
  canManageContext,
  checkContextAccess,
  countOpenItems,
  countVisibleContexts,
  isAdmin,
  readableContext,
  resolveContactAndMyRole,
  teamMatchesFocus,
} from './access';
import {
  cloneSettings,
  defaultTeamSettings,
  validateSettingsInput,
} from './settings';
import { validateUpdateTeamSettings } from './validate';

function teamInOrg(auth: WorkRequestAuth, teamId: string) {
  const team = auth.store.teams.get(teamId);
  return team && team.orgId === auth.caller.orgId ? team : undefined;
}

function memberCount(auth: WorkRequestAuth, teamId: string): number {
  const { caller, store } = auth;
  const ids = new Set<string>();
  for (const tm of store.teamMembers) {
    if (tm.orgId !== caller.orgId || tm.teamId !== teamId) continue;
    const membership = store.findMembership(caller.orgId, tm.userId);
    const user = store.users.get(tm.userId);
    if (
      membership &&
      membership.deactivatedAt === null &&
      user &&
      (user.status === 'active' || user.status === 'invited')
    ) {
      ids.add(tm.userId);
    }
  }
  return ids.size;
}

function teamSummary(
  auth: WorkRequestAuth,
  teamId: string,
  focus: { kind: 'project' | 'product'; id: string } | null
): SchemaOf<'WorkTeamSummary'> | null {
  const team = teamInOrg(auth, teamId);
  if (!team) return null;
  const { caller, state, acl, store } = auth;
  const extra = getExtras(state);
  const isMember =
    team.leadId === caller.userId ||
    store.teamMembers.some(
      (tm) =>
        tm.orgId === caller.orgId &&
        tm.teamId === team.id &&
        tm.userId === caller.userId
    );
  const savedSettings = extra.settings.get(team.id);
  const canManage = isAdmin(caller) || team.leadId === caller.userId;
  return {
    id: team.id,
    handle: team.handle,
    name: team.name,
    description: team.description,
    leadId: team.leadId,
    memberCount: memberCount(auth, team.id),
    contextCount: countVisibleContexts(state, acl, team.id),
    openCount: countOpenItems(state, caller, acl, team.id, focus ?? undefined),
    isMember,
    isPinned: extra.pins.has(`${caller.userId}:${team.id}`),
    settings: savedSettings ? cloneSettings(savedSettings) : defaultTeamSettings(team.id),
    canManageMembers: canManage,
    canManageWorkflow: canManage,
  };
}

export async function handleListWorkTeams(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const query = parseWorkTeamsQuery(ctx);
  if (!query.ok) return sendFail(ctx, query);
  const { caller, state, acl, store } = auth;
  if (caller.role === 'guest') return respond(ctx, fail('permission_denied'));
  if (query.value.projectId !== undefined && query.value.productId !== undefined) {
    return respond(ctx, invalidField('projectId'));
  }
  let limit = query.value.limit ?? 50;
  if (limit > 100) limit = 100;
  if (limit === 0) return respond(ctx, invalidField('limit'));
  let cursor: { name: string; id: string } | null = null;
  if (query.value.cursor !== undefined) {
    const decoded = decodeNameCursor(query.value.cursor);
    if (!decoded.ok) return sendFail(ctx, decoded);
    cursor = decoded.value;
  }
  let focus: { kind: 'project' | 'product'; id: string } | null = null;
  if (query.value.projectId !== undefined) {
    const parsed = parseUuidField(query.value.projectId, 'projectId');
    if (!parsed.ok) return sendFail(ctx, parsed);
    focus = { kind: 'project', id: parsed.value };
  } else if (query.value.productId !== undefined) {
    const parsed = parseUuidField(query.value.productId, 'productId');
    if (!parsed.ok) return sendFail(ctx, parsed);
    focus = { kind: 'product', id: parsed.value };
  }
  if (focus) {
    const access = checkContextAccess(state, store, caller, acl, focus.kind, focus.id, false);
    if (!access.ok) return sendFail(ctx, access);
  }
  const mineOnly = query.value.mine ?? false;
  const rawSearch = query.value.q !== undefined ? trimWhitespace(query.value.q) : '';
  const search = rawSearch.length > 0 ? rawSearch.toLowerCase() : null;
  const extra = getExtras(state);
  const rows = [...store.teams.values()]
    .filter((team) => team.orgId === caller.orgId)
    .filter(
      (team) =>
        search === null ||
        team.name.toLowerCase().includes(search) ||
        team.handle.toLowerCase().includes(search)
    )
    .filter(
      (team) =>
        !mineOnly ||
        team.leadId === caller.userId ||
        store.teamMembers.some(
          (tm) =>
            tm.orgId === caller.orgId &&
            tm.teamId === team.id &&
            tm.userId === caller.userId
        ) ||
        extra.pins.has(`${caller.userId}:${team.id}`)
    )
    .filter((team) => !focus || teamMatchesFocus(state, acl, team.id, focus))
    .sort((a, b) => {
      const an = a.name.toLowerCase();
      const bn = b.name.toLowerCase();
      if (an !== bn) return an < bn ? -1 : 1;
      if (a.name !== b.name) return a.name < b.name ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })
    .filter((team) => {
      if (!cursor) return true;
      const lower = team.name.toLowerCase();
      const cursorLower = cursor.name.toLowerCase();
      if (lower !== cursorLower) return lower > cursorLower;
      if (team.name !== cursor.name) return team.name > cursor.name;
      return team.id > cursor.id;
    });
  const hasMore = rows.length > limit;
  const selected = rows.slice(0, limit);
  const data = selected
    .map((team) => teamSummary(auth, team.id, focus))
    .filter((row): row is SchemaOf<'WorkTeamSummary'> => row !== null);
  const nextCursor =
    hasMore && data.length > 0
      ? encodeNameCursor(data[data.length - 1].name, data[data.length - 1].id)
      : null;
  return respond(ctx, ok({ data, nextCursor }));
}

export async function handleListTeamContexts(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const teamId = parseUuidField(ctx.params.teamId ?? '', 'teamId');
  if (!teamId.ok) return sendFail(ctx, teamId);
  const query = parsePageParams(ctx, 'page');
  if (!query.ok) return sendFail(ctx, query);
  const { caller, state, acl, store } = auth;
  if (caller.role === 'guest') return respond(ctx, fail('permission_denied'));
  const bounds = pageBounds(query.value);
  if (!bounds.ok) return sendFail(ctx, bounds);
  if (!teamInOrg(auth, teamId.value)) return respond(ctx, fail('not_found'));

  const rows: SchemaOf<'TeamContextRow'>[] = [];
  const links = [...getExtras(state).links.values()]
    .filter((link) => link.teamId === teamId.value && link.id > bounds.value.cursor)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const link of links) {
    if (!readableContext(state, acl, link.kind, link.contextId)) continue;
    const context =
      link.kind === 'project'
        ? state.projects.get(link.contextId)
        : state.products.get(link.contextId);
    if (!context) continue;
    const participants = activeParticipantsForLink(
      store,
      caller.orgId,
      link.teamId,
      link.participants
    );
    const contact = resolveContactAndMyRole(link.contactId, caller.userId, participants);
    rows.push({
      id: link.id,
      contextType: link.kind,
      contextId: link.contextId,
      name: context.name,
      key: link.kind === 'project' ? (context as SchemaOf<'WorkProject'>).key : null,
      teamId: link.teamId,
      responsibility: link.responsibility,
      contactId: contact.contactId,
      hasMissingContact: contact.hasMissingContact,
      participantCount: participants.length,
      myRoleLabel: contact.myRoleLabel,
      openCount: countOpenItems(state, caller, acl, link.teamId, {
        kind: link.kind,
        id: link.contextId,
      }),
      isArchived:
        link.kind === 'project'
          ? (context as SchemaOf<'WorkProject'>).state === 'archived'
          : (context as SchemaOf<'WorkProduct'>).isArchived,
      version: link.version,
      canManageParticipation: canManageContext(
        state,
        store,
        caller,
        acl,
        link.kind,
        link.contextId
      ),
    });
  }
  const hasMore = rows.length > bounds.value.limit;
  const data = rows.slice(0, bounds.value.limit);
  const nextCursor = hasMore && data.length > 0 ? data[data.length - 1].id : null;
  return respond(ctx, ok({ data, nextCursor }));
}

export async function handleListPersonRoles(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const userId = parseUuidField(ctx.params.userId ?? '', 'userId');
  if (!userId.ok) return sendFail(ctx, userId);
  const query = parsePageParams(ctx, 'page');
  if (!query.ok) return sendFail(ctx, query);
  const { caller, state, acl, store } = auth;
  if (caller.role === 'guest') return respond(ctx, fail('permission_denied'));
  const bounds = pageBounds(query.value);
  if (!bounds.ok) return sendFail(ctx, bounds);
  const membership = store.findMembership(caller.orgId, userId.value);
  const user = store.users.get(userId.value);
  if (!membership || !user) return respond(ctx, fail('not_found'));
  if (
    membership.deactivatedAt !== null ||
    user.status !== 'active'
  ) {
    return respond(ctx, ok({ data: [], nextCursor: null }));
  }

  const rows: SchemaOf<'PersonRoleRow'>[] = [];
  const extra = getExtras(state);
  for (const link of extra.links.values()) {
    if (!readableContext(state, acl, link.kind, link.contextId)) continue;
    const team = teamInOrg(auth, link.teamId);
    if (!team) continue;
    const inTeam = store.teamMembers.some(
      (tm) =>
        tm.orgId === caller.orgId &&
        tm.teamId === link.teamId &&
        tm.userId === userId.value
    );
    if (!inTeam) continue;
    const context =
      link.kind === 'project'
        ? state.projects.get(link.contextId)
        : state.products.get(link.contextId);
    if (!context) continue;
    for (const participant of link.participants) {
      if (participant.userId !== userId.value) continue;
      rows.push({
        id: participant.id,
        contextType: link.kind,
        contextId: link.contextId,
        name: context.name,
        teamId: link.teamId,
        teamName: team.name,
        roleLabel: participant.roleLabel,
        responsibility: link.responsibility,
        isIndividual: false,
      });
    }
  }
  for (const contributor of extra.contributors.values()) {
    if (contributor.userId !== userId.value) continue;
    if (!readableContext(state, acl, contributor.kind, contributor.contextId)) continue;
    const context =
      contributor.kind === 'project'
        ? state.projects.get(contributor.contextId)
        : state.products.get(contributor.contextId);
    if (!context) continue;
    rows.push({
      id: contributor.id,
      contextType: contributor.kind,
      contextId: contributor.contextId,
      name: context.name,
      teamId: null,
      teamName: null,
      roleLabel: contributor.roleLabel,
      responsibility: null,
      isIndividual: true,
    });
  }
  const sorted = rows
    .filter((row) => row.id > bounds.value.cursor)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const hasMore = sorted.length > bounds.value.limit;
  const data = sorted.slice(0, bounds.value.limit);
  const nextCursor = hasMore && data.length > 0 ? data[data.length - 1].id : null;
  return respond(ctx, ok({ data, nextCursor }));
}

export async function handlePinWorkTeam(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const teamId = parseUuidField(ctx.params.teamId ?? '', 'teamId');
  if (!teamId.ok) return sendFail(ctx, teamId);
  const { caller, state, store } = auth;
  if (caller.role === 'guest') return respond(ctx, fail('permission_denied'));
  if (!teamInOrg(auth, teamId.value)) return respond(ctx, fail('not_found'));
  const extra = getExtras(state);
  const key = `${caller.userId}:${teamId.value}`;
  if (!extra.pins.has(key)) {
    extra.pins.add(key);
    store.audit(caller.orgId, 'work.team_pinned', 'team', teamId.value, {
      teamId: teamId.value,
    });
  }
  return respondNoContent(ctx, ok(undefined));
}

export async function handleUnpinWorkTeam(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const teamId = parseUuidField(ctx.params.teamId ?? '', 'teamId');
  if (!teamId.ok) return sendFail(ctx, teamId);
  const { caller, state, store } = auth;
  if (caller.role === 'guest') return respond(ctx, fail('permission_denied'));
  if (!teamInOrg(auth, teamId.value)) return respond(ctx, fail('not_found'));
  const extra = getExtras(state);
  const key = `${caller.userId}:${teamId.value}`;
  if (extra.pins.delete(key)) {
    store.audit(caller.orgId, 'work.team_unpinned', 'team', teamId.value, {
      teamId: teamId.value,
    });
  }
  return respondNoContent(ctx, ok(undefined));
}

export function handleGetTeamSettings(ctx: RequestContext): Response {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const teamId = parseUuidField(ctx.params.teamId ?? '', 'teamId');
  if (!teamId.ok) return sendFail(ctx, teamId);
  const { caller, state } = auth;
  if (caller.role === 'guest') return respond(ctx, fail('permission_denied'));
  if (!teamInOrg(auth, teamId.value)) return respond(ctx, fail('not_found'));
  const saved = getExtras(state).settings.get(teamId.value);
  return respond(
    ctx,
    ok(saved ? cloneSettings(saved) : defaultTeamSettings(teamId.value))
  );
}

export async function handleUpdateTeamSettings(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const raw = await readObject(ctx);
  if (!raw.ok) return sendFail(ctx, raw);
  const input = validateUpdateTeamSettings(raw.value);
  if (!input.ok) return sendFail(ctx, input);
  const teamId = parseUuidField(ctx.params.teamId ?? '', 'teamId');
  if (!teamId.ok) return sendFail(ctx, teamId);
  const { caller, state, store } = auth;
  if (caller.role === 'guest') return respond(ctx, fail('permission_denied'));
  const expected = validateExpectedVersion(input.value.expectedVersion, '/expectedVersion');
  if (!expected.ok) return sendFail(ctx, expected);
  const settings = validateSettingsInput(input.value, '');
  if (!settings.ok) return sendFail(ctx, settings);
  const team = teamInOrg(auth, teamId.value);
  if (!team) return respond(ctx, fail('not_found'));
  if (!isAdmin(caller) && team.leadId !== caller.userId) {
    return respond(ctx, fail('permission_denied'));
  }
  const extra = getExtras(state);
  const existing = extra.settings.get(teamId.value);
  let newVersion: number;
  if (existing) {
    if (existing.version !== expected.value) return respond(ctx, fail('conflict'));
    newVersion = existing.version + 1;
  } else {
    if (expected.value !== 1) return respond(ctx, fail('conflict'));
    newVersion = 2;
  }
  const updated: SchemaOf<'TeamSettings'> = {
    teamId: teamId.value,
    template: settings.value.template,
    defaultView: settings.value.defaultView,
    defaultTypeId: settings.value.defaultTypeId,
    stages: settings.value.stages,
    version: newVersion,
  };
  extra.settings.set(teamId.value, updated);
  store.audit(caller.orgId, 'work.team_settings_updated', 'team', teamId.value, {
    teamId: teamId.value,
    template: updated.template,
    defaultView: updated.defaultView,
    version: newVersion,
  });
  return respond(ctx, ok(cloneSettings(updated)));
}
