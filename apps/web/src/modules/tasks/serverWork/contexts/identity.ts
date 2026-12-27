import { useMemo } from 'react';
import { useAchilles } from '../../../../store/AchillesContext';
import { isOrgAdmin } from '../../../../lib/permissions';
import type { Team, UserProfile } from '../../../../types/achilles';
import type { WorkProduct, WorkProject } from '../../../../api/clients/work/contexts';
import type { RosterKind } from './data';

export function useDirectoryIdentity() {
  const app = useAchilles();
  const { currentUser, users, teams } = app;
  return useMemo(
    () => ({
      app,
      currentUser,
      users,
      teams,
      isAdmin: isOrgAdmin(currentUser),
      isGuest: currentUser.orgRole === 'guest',
      activeUsers: users
        .filter((user) => user.orgRole !== 'guest')
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name)),
      teamMemberIds: (team: Pick<Team, 'leadId' | 'memberIds'>) =>
        Array.from(new Set([team.leadId, ...team.memberIds].filter(Boolean))),
    }),
    [app, currentUser, users, teams],
  );
}

export function activeUsersOf(users: readonly UserProfile[]): UserProfile[] {
  return users
    .filter((user) => user.orgRole !== 'guest')
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function eligibleTeamMembers(team: Pick<Team, 'leadId' | 'memberIds'>, users: readonly UserProfile[]) {
  const byId = new Map(users.map((user) => [user.id, user]));
  return Array.from(new Set([team.leadId, ...team.memberIds].filter(Boolean)))
    .map((id) => byId.get(id))
    .filter((user): user is UserProfile => Boolean(user && user.orgRole !== 'guest'))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function findUser(users: readonly UserProfile[], id: string | null | undefined) {
  return id ? users.find((user) => user.id === id) : undefined;
}

export function slugifyHandle(raw: string) {
  return raw
    .toLowerCase()
    .trim()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
}

export function projectKeyFromName(name: string) {
  const letters = name.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!letters) return 'PRJ';
  return letters.slice(0, 4);
}

export function preservedIds(ids: readonly string[], visibleIds: ReadonlySet<string>) {
  return ids.filter((id) => !visibleIds.has(id));
}

export interface ContextTarget {
  kind: RosterKind;
  id: string;
  name: string;
  archived: boolean;
  product?: WorkProduct;
  project?: WorkProject;
}

export function targetFromProps(product?: WorkProduct, project?: WorkProject): ContextTarget | null {
  if (product) {
    return {
      kind: 'product',
      id: product.id,
      name: product.name,
      archived: product.isArchived,
      product,
    };
  }
  if (project) {
    return {
      kind: 'project',
      id: project.id,
      name: project.name,
      archived: project.state === 'archived',
      project,
    };
  }
  return null;
}

/** UI hint only; every Work write is validated by the server. */
export function canManageContextCandidate(
  user: UserProfile,
  target: ContextTarget,
  teams: readonly Team[],
) {
  if (user.orgRole === 'guest' || target.archived) return false;
  if (target.kind === 'product') {
    const product = target.product;
    if (!product) return false;
    const canRead =
      product.ownerId === user.id ||
      product.visibility === 'company' ||
      product.memberIds.includes(user.id);
    return canRead && (isOrgAdmin(user) || product.ownerId === user.id);
  }
  const project = target.project;
  if (!project) return false;
  const canRead =
    project.visibility === 'company'
      ? true
      : project.visibility === 'team'
        ? isOrgAdmin(user) ||
          project.leadId === user.id ||
          project.memberIds.includes(user.id) ||
          teams.find((team) => team.id === project.ownerTeamId)?.leadId === user.id
        : project.leadId === user.id || project.memberIds.includes(user.id);
  if (!canRead) return false;
  if (isOrgAdmin(user) || project.leadId === user.id) return true;
  if (project.visibility === 'private' || !project.ownerTeamId) return false;
  const ownerTeam = teams.find((team) => team.id === project.ownerTeamId);
  return ownerTeam?.leadId === user.id;
}

export function canManageProductCandidate(user: UserProfile, product: WorkProduct) {
  if (user.orgRole === 'guest') return false;
  const canRead =
    product.ownerId === user.id ||
    product.visibility === 'company' ||
    product.memberIds.includes(user.id);
  return canRead && (isOrgAdmin(user) || product.ownerId === user.id);
}

export function canManageProjectCandidate(
  user: UserProfile,
  project: WorkProject,
  teams: readonly Team[],
) {
  if (user.orgRole === 'guest' || project.state === 'archived') return false;
  const memberIds = Array.isArray(project.memberIds) ? project.memberIds : [];
  const canRead =
    project.visibility === 'company'
      ? true
      : project.visibility === 'team'
        ? isOrgAdmin(user) ||
          project.leadId === user.id ||
          memberIds.includes(user.id) ||
          teams.find((team) => team.id === project.ownerTeamId)?.leadId === user.id
        : project.leadId === user.id || memberIds.includes(user.id);
  if (!canRead) return false;
  if (isOrgAdmin(user) || project.leadId === user.id) return true;
  if (project.visibility === 'private' || !project.ownerTeamId) return false;
  return teams.find((team) => team.id === project.ownerTeamId)?.leadId === user.id;
}

export function visibilityLabel(visibility: string) {
  if (visibility === 'private') return 'Private';
  if (visibility === 'team') return 'Team only';
  return 'Company';
}
