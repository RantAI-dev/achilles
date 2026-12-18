import type { CallerContext } from '../../handlers/auth';
import { computeMembershipStatus, type DemoStore } from '../../store';
import type { WorkItem, WorkState } from '../state';
import {
  type PersistedLink,
  type PersistedParticipant,
  type Res,
  type SchemaOf,
  type WorkAcl,
  contextKey,
  fail,
  getExtras,
  linkMapKey,
  ok,
} from './common';

export function isAdmin(caller: CallerContext): boolean {
  return caller.role === 'owner' || caller.role === 'admin';
}

export function isGuest(caller: CallerContext): boolean {
  return caller.role === 'guest';
}

export function membershipStatus(
  store: DemoStore,
  orgId: string,
  userId: string
): 'active' | 'invited' | 'deactivated' | null {
  const membership = store.findMembership(orgId, userId);
  const user = store.users.get(userId);
  if (!membership || !user) return null;
  return computeMembershipStatus(user, membership);
}

export function isActiveMembership(
  store: DemoStore,
  orgId: string,
  userId: string
): boolean {
  return membershipStatus(store, orgId, userId) === 'active';
}

export function isActiveInternalMember(
  store: DemoStore,
  orgId: string,
  userId: string
): boolean {
  const membership = store.findMembership(orgId, userId);
  if (!membership || membership.role === 'guest') return false;
  return membershipStatus(store, orgId, userId) === 'active';
}

export function canJoinTeam(
  store: DemoStore,
  orgId: string,
  userId: string
): boolean {
  const membership = store.findMembership(orgId, userId);
  if (!membership || membership.role === 'guest') return false;
  return membershipStatus(store, orgId, userId) !== 'deactivated';
}

export function activeTeamMemberIds(
  store: DemoStore,
  orgId: string,
  teamId: string
): Set<string> {
  const out = new Set<string>();
  for (const tm of store.teamMembers) {
    if (tm.orgId !== orgId || tm.teamId !== teamId) continue;
    if (out.has(tm.userId)) continue;
    const membership = store.findMembership(orgId, tm.userId);
    const user = store.users.get(tm.userId);
    if (
      membership &&
      membership.role !== 'guest' &&
      membership.deactivatedAt === null &&
      user?.status === 'active'
    ) {
      out.add(tm.userId);
    }
  }
  return out;
}

export function verifyActiveTeamMembers(
  store: DemoStore,
  orgId: string,
  teamId: string,
  participants: readonly { userId: string }[]
): boolean {
  const active = activeTeamMemberIds(store, orgId, teamId);
  return participants.every((p) => active.has(p.userId));
}

export function activeParticipantsForLink(
  store: DemoStore,
  orgId: string,
  teamId: string,
  raw: readonly PersistedParticipant[]
): SchemaOf<'TeamParticipant'>[] {
  const active = activeTeamMemberIds(store, orgId, teamId);
  return raw
    .filter((p) => active.has(p.userId))
    .map((p) => ({ userId: p.userId, roleLabel: p.roleLabel }))
    .sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
}

export function resolveContactAndMyRole(
  rawContactId: string,
  callerId: string,
  participants: readonly SchemaOf<'TeamParticipant'>[]
): { contactId: string | null; hasMissingContact: boolean; myRoleLabel: string | null } {
  const contactPresent = participants.some((p) => p.userId === rawContactId);
  const mine = participants.find((p) => p.userId === callerId);
  return {
    contactId: contactPresent ? rawContactId : null,
    hasMissingContact: !contactPresent,
    myRoleLabel: mine ? mine.roleLabel : null,
  };
}

function projectManager(
  state: WorkState,
  store: DemoStore,
  caller: CallerContext,
  id: string
): boolean {
  const row = state.projects.get(id);
  if (!row) return false;
  if (isAdmin(caller)) return true;
  if (row.leadId === caller.userId) return true;
  if (row.visibility === 'private' || !row.ownerTeamId) return false;
  const team = store.teams.get(row.ownerTeamId);
  return team?.orgId === caller.orgId && team.leadId === caller.userId;
}

function productManager(
  state: WorkState,
  caller: CallerContext,
  id: string
): boolean {
  const row = state.products.get(id);
  if (!row) return false;
  return isAdmin(caller) || row.ownerId === caller.userId;
}

/** `access::project`/`access::product` for roster and context routes. */
export function checkContextAccess(
  state: WorkState,
  store: DemoStore,
  caller: CallerContext,
  acl: WorkAcl,
  kind: 'project' | 'product',
  id: string,
  manage: boolean
): Res<void> {
  if (kind === 'project') {
    const row = state.projects.get(id);
    if (!row || !acl.project(id, false)) return fail('not_found');
  } else {
    const row = state.products.get(id);
    if (!row || !acl.product(id, false)) return fail('not_found');
  }
  if (caller.role === 'guest') return fail('permission_denied');
  if (!manage) return ok(undefined);
  if (kind === 'project') {
    if (!projectManager(state, store, caller, id)) return fail('permission_denied');
    if (state.projects.get(id)?.state !== 'active') return fail('conflict');
  } else {
    if (!productManager(state, caller, id)) return fail('permission_denied');
    if (state.products.get(id)?.isArchived) return fail('conflict');
  }
  return ok(undefined);
}

export function canManageContext(
  state: WorkState,
  store: DemoStore,
  caller: CallerContext,
  acl: WorkAcl,
  kind: 'project' | 'product',
  id: string
): boolean {
  if (caller.role === 'guest') return false;
  if (kind === 'project') {
    const row = state.projects.get(id);
    if (!row || !acl.project(id, false)) return false;
    return row.state === 'active' && projectManager(state, store, caller, id);
  }
  const row = state.products.get(id);
  if (!row || !acl.product(id, false)) return false;
  return !row.isArchived && productManager(state, caller, id);
}

export function readableContext(
  state: WorkState,
  acl: WorkAcl,
  kind: 'project' | 'product',
  id: string
): boolean {
  if (kind === 'project') {
    return state.projects.has(id) && acl.project(id, false);
  }
  return state.products.has(id) && acl.product(id, false);
}

export function productItemMatch(
  state: WorkState,
  item: WorkItem,
  productId: string
): boolean {
  if (Array.isArray(item.productIds) && item.productIds.includes(productId)) return true;
  if (item.featureIds.some(id => state.features.get(id)?.productId === productId)) return true;
  if (!item.projectId) return false;
  const links = state.projectLinks.get(item.projectId) ?? [];
  return links.some(
    (link) =>
      link.productId === productId &&
      (link.mode === 'all' ||
        (link.mode === 'selected' && link.itemIds.includes(item.id)))
  );
}

function projectArchived(
  state: WorkState,
  projectId: string | null | undefined
): boolean {
  if (!projectId) return false;
  return state.projects.get(projectId)?.state === 'archived';
}

export function countOpenItems(
  state: WorkState,
  _caller: CallerContext,
  acl: WorkAcl,
  teamId: string,
  context?: { kind: 'project' | 'product'; id: string }
): number {
  let count = 0;
  for (const item of state.items.values()) {
    if (item.teamId !== teamId) continue;
    if (item.isArchived || item.typeKey === 'epic') continue;
    if (item.category === 'done' || item.category === 'declined' || item.category === 'triage') {
      continue;
    }
    if (context?.kind === 'project') {
      if (item.projectId !== context.id) continue;
      const project = state.projects.get(context.id);
      if (!project || project.state === 'archived') continue;
    } else {
      if (context?.kind === 'product' && !productItemMatch(state, item, context.id)) continue;
      if (projectArchived(state, item.projectId)) continue;
    }
    if (!acl.item(item.id)) continue;
    count += 1;
  }
  return count;
}

export function activeLinksForTeam(
  state: WorkState,
  teamId: string
): PersistedLink[] {
  return [...getExtras(state).links.values()]
    .filter((link) => link.teamId === teamId)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function activeLinksForContext(
  state: WorkState,
  kind: 'project' | 'product',
  contextId: string
): PersistedLink[] {
  return [...getExtras(state).links.values()]
    .filter((link) => link.kind === kind && link.contextId === contextId)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function countVisibleContexts(
  state: WorkState,
  acl: WorkAcl,
  teamId: string
): number {
  let count = 0;
  for (const link of activeLinksForTeam(state, teamId)) {
    if (readableContext(state, acl, link.kind, link.contextId)) count += 1;
  }
  return count;
}

export function teamMatchesFocus(
  state: WorkState,
  acl: WorkAcl,
  teamId: string,
  context: { kind: 'project' | 'product'; id: string }
): boolean {
  const links = activeLinksForTeam(state, teamId);
  if (
    links.some(
      (link) => link.kind === context.kind && link.contextId === context.id
    )
  ) {
    return true;
  }
  for (const item of state.items.values()) {
    if (item.teamId !== teamId) continue;
    if (context.kind === 'project') {
      if (item.projectId !== context.id) continue;
      const project = state.projects.get(context.id);
      if (!project || project.state === 'archived') continue;
    } else {
      if (!productItemMatch(state, item, context.id)) continue;
      if (projectArchived(state, item.projectId)) continue;
    }
    if (acl.item(item.id)) return true;
  }
  return false;
}

export function teamLinkView(
  state: WorkState,
  store: DemoStore,
  caller: CallerContext,
  acl: WorkAcl,
  link: PersistedLink
): SchemaOf<'TeamLink'> {
  const team = store.teams.get(link.teamId);
  const teamOrg = team?.orgId === caller.orgId ? team : undefined;
  const teamLead = teamOrg?.leadId ?? '';
  const participants = activeParticipantsForLink(
    store,
    caller.orgId,
    link.teamId,
    link.participants
  );
  const contact = resolveContactAndMyRole(
    link.contactId,
    caller.userId,
    participants
  );
  return {
    id: link.id,
    teamId: link.teamId,
    teamName: teamOrg?.name ?? '',
    teamHandle: teamOrg?.handle ?? '',
    responsibility: link.responsibility,
    contactId: contact.contactId,
    hasMissingContact: contact.hasMissingContact,
    participants,
    myRoleLabel: contact.myRoleLabel,
    openCount: countOpenItems(state, caller, acl, link.teamId, {
      kind: link.kind,
      id: link.contextId,
    }),
    version: link.version,
    canManageParticipation: canManageContext(
      state,
      store,
      caller,
      acl,
      link.kind,
      link.contextId
    ),
    canManageMembers: isAdmin(caller) || teamLead === caller.userId,
  };
}

export function syncTeamLinkMirror(
  state: WorkState,
  store: DemoStore,
  caller: CallerContext,
  acl: WorkAcl,
  link: PersistedLink | null,
  kind: 'project' | 'product',
  contextId: string,
  teamId: string
): void {
  const key = contextKey(kind, contextId);
  let map = state.teamLinks.get(key);
  if (!map) {
    map = new Map();
    state.teamLinks.set(key, map);
  }
  if (!link) {
    map.delete(teamId);
    if (map.size === 0) state.teamLinks.delete(key);
    return;
  }
  map.set(teamId, teamLinkView(state, store, caller, acl, link));
}

export function findLink(
  state: WorkState,
  kind: 'project' | 'product',
  contextId: string,
  teamId: string
): PersistedLink | undefined {
  return getExtras(state).links.get(linkMapKey(kind, contextId, teamId));
}
