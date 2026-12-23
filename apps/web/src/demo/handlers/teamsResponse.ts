import type { components } from '../../api/schema.gen';
import { appearanceFields } from '../appearance';
import { computeMembershipStatus, type DemoStore, type TeamMemberRecord, type TeamRecord } from '../store';

type TeamResponse = components['schemas']['TeamResponse'];
export type TeamMemberResponse = components['schemas']['TeamMemberResponse'];

export function activeTeamMembers(store: DemoStore, orgId: string, teamId: string): TeamMemberRecord[] {
  return store.teamMembers.filter((tm) => {
    if (tm.orgId !== orgId || tm.teamId !== teamId) return false;
    const membership = store.findMembership(orgId, tm.userId);
    const user = store.users.get(tm.userId);
    return membership !== undefined && user !== undefined && computeMembershipStatus(user, membership) !== 'deactivated';
  });
}

export function toTeamResponse(store: DemoStore, team: TeamRecord): TeamResponse {
  return {
    id: team.id,
    handle: team.handle,
    name: team.name,
    description: team.description,
    leadId: team.leadId,
    autoSpace: team.autoSpace,
    defaultSpaceId: team.defaultSpaceId,
    memberCount: activeTeamMembers(store, team.orgId, team.id).length,
    ...appearanceFields(team),
    createdAt: team.createdAt,
    updatedAt: team.updatedAt,
  };
}

export function toTeamMemberResponse(store: DemoStore, team: TeamRecord, tm: TeamMemberRecord): TeamMemberResponse | null {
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
