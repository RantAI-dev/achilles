import { randomUuid } from '../lib/randomUuid';
import type { DemoStore, TeamRecord } from './store';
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

/**
 * A deleted team's Spaces survive with no team, so their members and assets are kept. A company Space it only
 * pointed at as its default stays as it is and moves its updatedAt, as on the server.
 */
export function detachTeamSpaces(store: DemoStore, orgId: string, teamId: string, defaultSpaceId: string | null): void {
  const now = store.nowIso();
  for (const space of store.workspace.spaces.values()) {
    if (space.orgId !== orgId) continue;
    if (space.teamId !== teamId) {
      if (space.id === defaultSpaceId) space.updatedAt = now;
      continue;
    }
    space.teamId = null;
    space.updatedAt = now;
    store.audit(orgId, 'workspace.space_team_detached', 'space', space.id);
  }
}
