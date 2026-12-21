import { randomUuid } from '../lib/randomUuid';
import { computeMembershipStatus, type DemoStore, type TeamRecord } from './store';
import type { SpaceRecord } from './workspaceStore';

/**
 * Gives a team with autoSpace on its default team Space. Idempotent: a team whose default Space exists keeps
 * it. Members and lead are not copied; they are read from the team at each read (workspaceAccess).
 */
export function provisionTeamSpace(store: DemoStore, team: TeamRecord): void {
  if (team.defaultSpaceId !== null && store.workspace.spaces.has(team.defaultSpaceId)) return;
  const now = store.nowIso();
  const space: SpaceRecord = {
    id: randomUuid(),
    orgId: team.orgId,
    name: team.name.slice(0, 120),
    description: '',
    visibility: 'team',
    defaultAccess: 'edit',
    teamId: team.id,
    icon: 'users',
    createdAt: now,
    updatedAt: now,
  };
  store.workspace.spaces.set(space.id, space);
  team.defaultSpaceId = space.id;
  store.audit(team.orgId, 'workspace.space_created', 'space', space.id);
}

/** Whether the person may hold a Space: in this org, not a guest, not deactivated. */
export function isActiveNonGuestMember(store: DemoStore, orgId: string, userId: string): boolean {
  const membership = store.findMembership(orgId, userId);
  const user = store.users.get(userId);
  if (!membership || !user) return false;
  if (membership.role === 'guest') return false;
  return computeMembershipStatus(user, membership) !== 'deactivated';
}

/** How many member rows effectively manage the Space and may still act on it. */
export function activeManagerCount(store: DemoStore, space: SpaceRecord): number {
  return store.workspace.spaceMembers.filter(
    (m) =>
      m.orgId === space.orgId &&
      m.spaceId === space.id &&
      (m.role === 'manager' || m.orgAdmin) &&
      isActiveNonGuestMember(store, space.orgId, m.userId)
  ).length;
}

/** Makes the person a direct manager of the Space, upgrading an existing member row. */
export function upsertSpaceManager(store: DemoStore, orgId: string, spaceId: string, userId: string): void {
  const membership = store.findMembership(orgId, userId);
  const orgAdmin = membership?.role === 'owner' || membership?.role === 'admin';
  const row = store.workspace.spaceMembers.find((m) => m.orgId === orgId && m.spaceId === spaceId && m.userId === userId);
  if (row) {
    row.role = 'manager';
    row.orgAdmin = orgAdmin;
  } else {
    store.workspace.spaceMembers.push({ orgId, spaceId, userId, role: 'manager', orgAdmin });
  }
}

/**
 * A deleted team's Spaces become private Spaces: files and direct managers stay, the lead is
 * promoted, and the deleting admin takes over only when nobody active remains — so a Space is
 * never left locked. A company Space the team only pointed at as its default stays as it is and
 * moves its updatedAt, as on the server.
 */
export function detachTeamSpaces(
  store: DemoStore,
  orgId: string,
  teamId: string,
  defaultSpaceId: string | null,
  leadId: string | null,
  actorId: string | null
): void {
  const now = store.nowIso();
  for (const space of store.workspace.spaces.values()) {
    if (space.orgId !== orgId) continue;
    if (space.teamId !== teamId) {
      if (space.id === defaultSpaceId) space.updatedAt = now;
      continue;
    }
    const fromVisibility = space.visibility;
    if (leadId !== null && isActiveNonGuestMember(store, orgId, leadId)) {
      upsertSpaceManager(store, orgId, space.id, leadId);
    }
    let managerCount = activeManagerCount(store, space);
    if (managerCount === 0 && actorId !== null && isActiveNonGuestMember(store, orgId, actorId)) {
      const actorRole = store.findMembership(orgId, actorId)?.role;
      if (actorRole === 'owner' || actorRole === 'admin') {
        upsertSpaceManager(store, orgId, space.id, actorId);
        managerCount = 1;
      }
    }
    space.visibility = 'private';
    space.teamId = null;
    space.updatedAt = now;
    store.audit(orgId, 'workspace.space_team_detached', 'space', space.id, {
      teamId,
      fromVisibility,
      toVisibility: 'private',
      managerCount,
    });
  }
}
