import type {
  AiExcludedFolder,
  SpaceCreationPolicy,
  TaskProject,
  Team,
  UserProfile,
  WorkspaceAsset,
  WorkspaceSpace,
} from '../types/achilles';

export function isOrgAdmin(user: UserProfile): boolean {
  return user.orgRole === 'owner' || user.orgRole === 'admin';
}

export function isTeamLead(userId: string, team: Team): boolean {
  return team.leadId === userId;
}

export function isAnyTeamLead(userId: string, teams: Team[]): boolean {
  return teams.some((t) => t.leadId === userId);
}

export function isTeamMember(userId: string, team: Team): boolean {
  return team.leadId === userId || team.memberIds.includes(userId);
}

export function canAccessAdminConsole(user: UserProfile): boolean {
  return isOrgAdmin(user);
}

export function canManageTeam(user: UserProfile, team: Team): boolean {
  return isOrgAdmin(user) || isTeamLead(user.id, team);
}

export function canDeleteOrCreateTeam(user: UserProfile): boolean {
  return isOrgAdmin(user);
}

export function canCreateSpace(
  user: UserProfile,
  teams: Team[],
  policy: SpaceCreationPolicy
): boolean {
  if (policy === 'admins_only') {
    return isOrgAdmin(user);
  }
  if (policy === 'admins_and_leads') {
    return isOrgAdmin(user) || isAnyTeamLead(user.id, teams);
  }
  return user.orgRole !== 'guest';
}

export function canViewSpace(
  user: UserProfile,
  space: WorkspaceSpace,
  teams: Team[]
): boolean {
  if (space.visibility === 'company') {
    return user.orgRole !== 'guest';
  }
  if (space.visibility === 'private') {
    return (
      space.managerIds.includes(user.id) ||
      (space.memberIds?.includes(user.id) ?? false)
    );
  }
  // 'team' visibility
  if (isOrgAdmin(user)) return true;
  if (space.managerIds.includes(user.id)) return true;
  if (space.teamId) {
    const team = teams.find((t) => t.id === space.teamId);
    if (team && isTeamMember(user.id, team)) return true;
  }
  return false;
}

export function canManageSpace(
  user: UserProfile,
  space: WorkspaceSpace,
  teams: Team[]
): boolean {
  if (space.managerIds.includes(user.id)) return true;
  if (space.visibility === 'private') {
    // True enterprise privacy: Org Admins do not bypass Private Spaces unless explicitly listed
    return isOrgAdmin(user) && (space.memberIds?.includes(user.id) ?? false);
  }
  if (isOrgAdmin(user)) return true;
  if (space.teamId) {
    const team = teams.find((t) => t.id === space.teamId);
    if (team && isTeamLead(user.id, team)) return true;
  }
  return false;
}

export function canEditInSpace(
  user: UserProfile,
  space: WorkspaceSpace,
  teams: Team[]
): boolean {
  if (canManageSpace(user, space, teams)) return true;
  return canViewSpace(user, space, teams) && space.defaultAccess === 'edit';
}

export function canViewAsset(
  user: UserProfile,
  asset: WorkspaceAsset,
  spaces: WorkspaceSpace[],
  teams: Team[]
): boolean {
  if (asset.spaceId) {
    const space = spaces.find((s) => s.id === asset.spaceId);
    if (space) {
      return canViewSpace(user, space, teams) || asset.ownerId === user.id;
    }
    return asset.ownerId === user.id || isOrgAdmin(user);
  }
  return (
    asset.ownerId === user.id ||
    asset.driveSection !== 'my-drive' ||
    isOrgAdmin(user)
  );
}

export function canAiRetrieveAsset(
  user: UserProfile,
  asset: WorkspaceAsset,
  spaces: WorkspaceSpace[],
  teams: Team[],
  aiExcludedFolders: AiExcludedFolder[]
): {
  allowed: boolean;
  reason?: 'no_space_access' | 'confidential_excluded' | 'folder_excluded';
} {
  if (!canViewAsset(user, asset, spaces, teams)) {
    return { allowed: false, reason: 'no_space_access' };
  }
  if (asset.aiExcluded === true) {
    return { allowed: false, reason: 'confidential_excluded' };
  }

  const space = asset.spaceId
    ? spaces.find((s) => s.id === asset.spaceId)
    : undefined;
  const folderLower = asset.folder.trim().toLowerCase();
  const wikiLower = asset.wikiSpace?.trim().toLowerCase() ?? '';
  const spaceLower = space?.name.trim().toLowerCase() ?? '';

  const excludedFolderMatch = aiExcludedFolders.some((f) => {
    if (!f.excluded) return false;
    const fname = f.name.trim().toLowerCase();
    const fdept = f.department.trim().toLowerCase();
    return (
      fname === folderLower ||
      fdept === folderLower ||
      (wikiLower && fname === wikiLower) ||
      (spaceLower && (fname === spaceLower || spaceLower.includes(fdept)))
    );
  });

  if (excludedFolderMatch) {
    return { allowed: false, reason: 'folder_excluded' };
  }

  return { allowed: true };
}

export function canTriageProject(
  user: UserProfile,
  project: TaskProject | undefined,
  teams: Team[]
): boolean {
  if (isOrgAdmin(user)) return true;
  if (project?.leadId === user.id) return true;
  if (project?.ownerTeamId) {
    const team = teams.find((t) => t.id === project.ownerTeamId);
    if (team && isTeamLead(user.id, team)) return true;
  }
  if (!project && isAnyTeamLead(user.id, teams)) return true;
  return false;
}

export function getPersonaRoleBadge(
  user: UserProfile,
  teams: Team[]
): { label: string; kind: 'admin' | 'lead' | 'member' | 'guest' } {
  if (isOrgAdmin(user)) {
    return { label: 'Org Admin', kind: 'admin' };
  }
  if (isAnyTeamLead(user.id, teams)) {
    return { label: 'Team Lead', kind: 'lead' };
  }
  if (user.orgRole === 'guest') {
    return { label: 'Guest', kind: 'guest' };
  }
  return { label: 'Member', kind: 'member' };
}
