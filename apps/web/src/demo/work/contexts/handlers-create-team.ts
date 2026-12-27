import {
  charLength,
  hasControlChars,
  parseUuid,
  trimWhitespace,
} from '../../http';
import type { RequestContext } from '../../handlers/auth';
import type { TeamMemberRecord, TeamRecord } from '../../store';
import {
  type PersistedLink,
  type Res,
  type SchemaOf,
  type WorkItem,
  type WorkRequestAuth,
  fail,
  getExtras,
  invalidField,
  ok,
  openWork,
  parseUuidField,
  readIdempotencyKey,
  readObject,
  replayReceipt,
  respond,
  saveReceipt,
  sendFail,
  uuidv7,
  validateExpectedVersion,
  validateText,
} from './common';
import {
  checkContextAccess,
  isActiveInternalMember,
  isAdmin,
  canJoinTeam,
} from './access';
import { appearanceErrors, patchedAppearance } from '../../appearance';
import { linkTeamInTransaction } from './handlers-links';
import { cloneSettings, validateSettingsInput } from './settings';
import { validateCreateWorkTeamRequest } from './validate';

interface Snapshot {
  teams: Map<string, TeamRecord>;
  teamMembers: TeamMemberRecord[];
  auditLength: number;
  settings: Map<string, SchemaOf<'TeamSettings'>>;
  links: Map<string, PersistedLink>;
  teamLinks: Map<string, Map<string, SchemaOf<'TeamLink'>>>;
  items: Map<string, WorkItem>;
}

function snapshot(auth: WorkRequestAuth): Snapshot {
  const { store, state } = auth;
  return {
    teams: new Map(store.teams),
    teamMembers: store.teamMembers.slice(),
    auditLength: store.auditLogs.length,
    settings: new Map(getExtras(state).settings),
    links: new Map(getExtras(state).links),
    teamLinks: new Map(
      [...state.teamLinks.entries()].map(([key, map]) => [key, new Map(map)])
    ),
    items: new Map(state.items),
  };
}

function restore(auth: WorkRequestAuth, snap: Snapshot): void {
  const { store, state } = auth;
  store.teams.clear();
  for (const [key, value] of snap.teams) store.teams.set(key, value);
  store.teamMembers.length = 0;
  store.teamMembers.push(...snap.teamMembers);
  store.auditLogs.length = snap.auditLength;
  const extra = getExtras(state);
  extra.settings.clear();
  for (const [key, value] of snap.settings) extra.settings.set(key, value);
  extra.links.clear();
  for (const [key, value] of snap.links) extra.links.set(key, value);
  state.teamLinks.clear();
  for (const [key, map] of snap.teamLinks) state.teamLinks.set(key, map);
  state.items.clear();
  for (const [key, value] of snap.items) state.items.set(key, value);
}

function validHandle(handle: string): boolean {
  return handle.length <= 50 && /^[a-z0-9][a-z0-9_-]{0,49}$/.test(handle);
}

function createTeamRecord(
  auth: WorkRequestAuth,
  input: SchemaOf<'CreateWorkTeamRequest'>
): Res<SchemaOf<'CreatedWorkTeam'>> {
  const { caller, state, acl, store } = auth;
  if (caller.role === 'guest' || !isAdmin(caller)) {
    return fail('permission_denied');
  }
  const teamInput = input.team;
  if (!validHandle(teamInput.handle)) return invalidField('/team/handle');
  const name = trimWhitespace(teamInput.name);
  if (
    name.length === 0 ||
    charLength(name) > 120 ||
    hasControlChars(name)
  ) {
    return invalidField('/team/name');
  }
  const description = trimWhitespace(teamInput.description ?? '');
  if (charLength(description) > 500 || hasControlChars(description)) {
    return invalidField('/team/description');
  }
  if (teamInput.autoSpace) return invalidField('/team/autoSpace');
  const [appearanceError] = appearanceErrors({ ...teamInput });
  if (appearanceError) return invalidField(`/team${appearanceError.field}`);
  if (teamInput.memberIds.length > 500) {
    return invalidField('/team/memberIds');
  }
  const leadId = parseUuidField(teamInput.leadId, '/team/leadId');
  if (!leadId.ok) return leadId;
  if (!canJoinTeam(store, caller.orgId, leadId.value)) {
    return invalidField('/team/leadId');
  }
  const seen = new Set<string>([leadId.value]);
  const roster = [leadId.value];
  for (const raw of teamInput.memberIds) {
    const userId = parseUuid(raw);
    if (!userId || !canJoinTeam(store, caller.orgId, userId)) {
      return invalidField('/team/memberIds');
    }
    if (!seen.has(userId)) {
      seen.add(userId);
      roster.push(userId);
    }
  }
  for (const team of store.teams.values()) {
    if (team.orgId === caller.orgId && team.handle === teamInput.handle) {
      return fail('conflict');
    }
  }

  const snap = snapshot(auth);
  const rollback = (failure: Res<never> | { ok: false }): Res<SchemaOf<'CreatedWorkTeam'>> => {
    restore(auth, snap);
    return failure as Res<SchemaOf<'CreatedWorkTeam'>>;
  };

  const teamId = uuidv7();
  const now = store.nowIso();
  const team: TeamRecord = {
    id: teamId,
    orgId: caller.orgId,
    handle: teamInput.handle,
    name,
    description,
    leadId: leadId.value,
    autoSpace: false,
    defaultSpaceId: null,
    ...patchedAppearance({ ...teamInput }),
    createdAt: now,
    updatedAt: now,
  };
  store.teams.set(teamId, team);
  for (const userId of roster) {
    store.teamMembers.push({
      id: uuidv7(),
      orgId: caller.orgId,
      teamId,
      userId,
      addedAt: now,
    });
  }
  store.audit(caller.orgId, 'team.created', 'team', teamId, {
    handle: teamInput.handle,
    leadId: leadId.value,
    memberCount: roster.length,
  });

  const settingsInput = validateSettingsInput(input.settings, '/settings');
  if (!settingsInput.ok) return rollback(settingsInput);
  const settings: SchemaOf<'TeamSettings'> = {
    teamId,
    template: settingsInput.value.template,
    defaultView: settingsInput.value.defaultView,
    defaultTypeId: settingsInput.value.defaultTypeId,
    stages: settingsInput.value.stages,
    version: 1,
  };
  getExtras(state).settings.set(teamId, settings);

  let linkId: string | null = null;
  const ctx = input.context ?? null;
  if (ctx !== null) {
    if (ctx.kind !== 'project' && ctx.kind !== 'product') {
      return rollback(invalidField('/context/kind'));
    }
    const contextId = parseUuidField(ctx.id, '/context/id');
    if (!contextId.ok) return rollback(contextId);
    if (!isActiveInternalMember(store, caller.orgId, leadId.value)) {
      return rollback(invalidField('/team/leadId'));
    }
    let responsibility = 'Delivery';
    if (ctx.responsibility !== null && ctx.responsibility !== undefined) {
      const parsed = validateText(ctx.responsibility, 96, '/context/responsibility');
      if (!parsed.ok) return rollback(parsed);
      responsibility = parsed.value;
    }
    let leadRole = 'Team lead';
    if (ctx.leadRoleLabel !== null && ctx.leadRoleLabel !== undefined) {
      const parsed = validateText(ctx.leadRoleLabel, 60, '/context/leadRoleLabel');
      if (!parsed.ok) return rollback(parsed);
      leadRole = parsed.value;
    }
    const linked = linkTeamInTransaction(auth, ctx.kind, contextId.value, {
      teamId,
      responsibility,
      contactId: leadId.value,
      participants: [{ userId: leadId.value, roleLabel: leadRole }],
    });
    if (!linked.ok) return rollback(linked);
    linkId = linked.value.id;
  }

  let assignedItemId: string | null = null;
  const assignment = input.assignment ?? null;
  if (assignment !== null) {
    const itemId = parseUuidField(assignment.itemId, '/assignment/itemId');
    if (!itemId.ok) return rollback(itemId);
    const expected = validateExpectedVersion(
      assignment.expectedVersion,
      '/assignment/expectedVersion'
    );
    if (!expected.ok) return rollback(expected);
    const item = state.items.get(itemId.value);
    if (!item || !acl.item(itemId.value)) return rollback(fail('not_found'));
    if (item.projectId) {
      const project = state.projects.get(item.projectId);
      if (project && project.state !== 'active') return rollback(fail('conflict'));
    }
    if (item.isArchived || item.version !== expected.value) return rollback(fail('conflict'));
    const updated: WorkItem = {
      ...item,
      teamId,
      version: item.version + 1,
    };
    state.items.set(itemId.value, updated);
    state.teamDetachedItems.delete(itemId.value);
    store.audit(caller.orgId, 'work.item_team_assigned', 'task', itemId.value, {
      itemId: itemId.value,
      teamId,
      version: updated.version,
    });
    assignedItemId = itemId.value;
  }

  return ok({
    teamId,
    linkId,
    itemId: assignedItemId,
    settings: cloneSettings(settings),
  });
}

export async function handleCreateWorkTeam(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const raw = await readObject(ctx);
  if (!raw.ok) return sendFail(ctx, raw);
  const input = validateCreateWorkTeamRequest(raw.value);
  if (!input.ok) return sendFail(ctx, input);
  const key = readIdempotencyKey(ctx);
  if (!key.ok) return sendFail(ctx, key);
  const { caller, state, acl, store } = auth;
  const replay = replayReceipt<SchemaOf<'CreatedWorkTeam'>>(
    state,
    caller.userId,
    '/work-teams',
    key.value,
    input.value
  );
  if (replay.status === 'conflict') return respond(ctx, fail('conflict'));
  if (replay.status === 'match') {
    if (caller.role === 'guest' || !isAdmin(caller)) {
      return respond(ctx, fail('permission_denied'));
    }
    const saved = replay.value;
    const savedTeamId = parseUuidField(saved.teamId, 'teamId');
    if (!savedTeamId.ok) return sendFail(ctx, savedTeamId);
    const team = store.teams.get(savedTeamId.value);
    if (!team || team.orgId !== caller.orgId) {
      return respond(ctx, fail('not_found'));
    }
    const ctxInput = input.value.context ?? null;
    if (ctxInput !== null) {
      const contextId = parseUuidField(ctxInput.id, '/context/id');
      if (!contextId.ok) return sendFail(ctx, contextId);
      if (ctxInput.kind !== 'project' && ctxInput.kind !== 'product') {
        return respond(ctx, invalidField('/context/kind'));
      }
      const access = checkContextAccess(
        state,
        store,
        caller,
        acl,
        ctxInput.kind,
        contextId.value,
        false
      );
      if (!access.ok) return sendFail(ctx, access);
    }
    const savedItemId = saved.itemId ?? null;
    if (savedItemId !== null) {
      const itemId = parseUuidField(savedItemId, 'itemId');
      if (!itemId.ok) return sendFail(ctx, itemId);
      const item = state.items.get(itemId.value);
      if (!item || !acl.item(itemId.value)) return respond(ctx, fail('not_found'));
    }
    return respond(ctx, ok(saved), 201);
  }
  const created = createTeamRecord(auth, input.value);
  if (!created.ok) return sendFail(ctx, created);
  saveReceipt(state, caller.userId, '/work-teams', key.value, input.value, created.value);
  return respond(ctx, ok(created.value), 201);
}
