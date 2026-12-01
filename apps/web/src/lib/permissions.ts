import type {
  AiExcludedFolder,
  ApprovalRequest,
  CalendarEvent,
  ChatChannel,
  CopilotSession,
  EmailMessage,
  InboxNotification,
  MeetingRecord,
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
  const isExplicitGuest = asset.guests.some(
    (g) => g.email.toLowerCase() === user.email.toLowerCase()
  );

  // Personal My Drive files (not placed in a shared Space) are strictly private to their owner.
  // Even Org Admins cannot browse another user's private My Drive.
  if (!asset.spaceId && asset.driveSection === 'my-drive') {
    return asset.ownerId === user.id || isExplicitGuest;
  }

  if (asset.spaceId) {
    const space = spaces.find((s) => s.id === asset.spaceId);
    if (space) {
      return (
        canViewSpace(user, space, teams) ||
        asset.ownerId === user.id ||
        isExplicitGuest
      );
    }
    return asset.ownerId === user.id || isExplicitGuest;
  }

  // Unspaced shared assets: external guests only see files explicitly shared with them
  if (user.orgRole === 'guest') {
    return asset.ownerId === user.id || isExplicitGuest;
  }

  return asset.ownerId === user.id || asset.driveSection !== 'my-drive';
}

function isExplicitGuestEditor(user: UserProfile, asset: WorkspaceAsset): boolean {
  return asset.guests.some(
    (g) => g.email.toLowerCase() === user.email.toLowerCase() && g.role === 'Editor'
  );
}

export function canEditAsset(
  user: UserProfile,
  asset: WorkspaceAsset,
  spaces: WorkspaceSpace[],
  teams: Team[]
): boolean {
  if (!canViewAsset(user, asset, spaces, teams)) return false;

  if (asset.spaceId) {
    const space = spaces.find((s) => s.id === asset.spaceId);
    if (space) {
      return canEditInSpace(user, space, teams) || isExplicitGuestEditor(user, asset);
    }
    return asset.ownerId === user.id || isExplicitGuestEditor(user, asset);
  }

  // Unspaced assets: never blindly editable
  if (asset.driveSection === 'my-drive' || asset.driveSection === 'shared-with-me') {
    return asset.ownerId === user.id || isExplicitGuestEditor(user, asset);
  }

  // Unspaced shared-drives asset
  return (
    asset.ownerId === user.id ||
    (user.orgRole !== 'guest' && isOrgAdmin(user)) ||
    isExplicitGuestEditor(user, asset)
  );
}

export function canMoveAsset(
  user: UserProfile,
  asset: WorkspaceAsset,
  spaces: WorkspaceSpace[],
  teams: Team[]
): boolean {
  if (!canViewAsset(user, asset, spaces, teams)) return false;

  // External guests may only organize files they personally own, never shared/space files
  if (user.orgRole === 'guest') {
    return asset.ownerId === user.id;
  }

  if (asset.spaceId) {
    const space = spaces.find((s) => s.id === asset.spaceId);
    return space ? canEditInSpace(user, space, teams) : asset.ownerId === user.id;
  }

  if (asset.driveSection === 'shared-drives') {
    return asset.ownerId === user.id || isOrgAdmin(user);
  }

  return asset.ownerId === user.id;
}

export function canShareAsset(
  user: UserProfile,
  asset: WorkspaceAsset,
  spaces: WorkspaceSpace[],
  teams: Team[]
): boolean {
  if (!canViewAsset(user, asset, spaces, teams)) return false;
  if (asset.ownerId === user.id) return true;

  // External guests cannot re-share or invite others to files they do not own
  if (user.orgRole === 'guest') return false;

  if (!asset.spaceId) {
    if (asset.driveSection === 'shared-drives') {
      return isOrgAdmin(user);
    }
    return false;
  }

  const space = spaces.find((s) => s.id === asset.spaceId);
  if (!space) return false;
  if (space.visibility === 'private') {
    return canManageSpace(user, space, teams);
  }
  return canManageSpace(user, space, teams) || canEditInSpace(user, space, teams);
}

export function getCollaboratorIdsForGuest(
  user: UserProfile,
  channels: ChatChannel[],
  projects: TaskProject[],
  spaces: WorkspaceSpace[],
  teams: Team[]
): Set<string> {
  const ids = new Set<string>();
  for (const ch of channels) {
    if (canViewChannel(user, ch)) {
      for (const uid of ch.memberIds) {
        if (uid !== user.id) ids.add(uid);
      }
    }
  }
  for (const proj of projects) {
    if (proj.status !== 'archived' && canViewProject(user, proj, teams)) {
      if (proj.leadId !== user.id) ids.add(proj.leadId);
      for (const uid of proj.memberIds) {
        if (uid !== user.id) ids.add(uid);
      }
    }
  }
  for (const sp of spaces) {
    if (canViewSpace(user, sp, teams)) {
      for (const uid of sp.managerIds) {
        if (uid !== user.id) ids.add(uid);
      }
      for (const uid of sp.memberIds ?? []) {
        if (uid !== user.id) ids.add(uid);
      }
    }
  }
  return ids;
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

export function canViewProject(
  user: UserProfile,
  project: TaskProject,
  teams: Team[]
): boolean {
  if (project.visibility === 'company') {
    return user.orgRole !== 'guest';
  }
  if (project.visibility === 'private') {
    return project.leadId === user.id || project.memberIds.includes(user.id);
  }
  // 'team' visibility
  if (
    isOrgAdmin(user) ||
    project.leadId === user.id ||
    project.memberIds.includes(user.id)
  ) {
    return true;
  }
  if (project.ownerTeamId) {
    const team = teams.find((t) => t.id === project.ownerTeamId);
    if (team && isTeamMember(user.id, team)) return true;
  }
  return false;
}

export function canManageProject(
  user: UserProfile,
  project: TaskProject,
  teams: Team[]
): boolean {
  if (project.leadId === user.id) return true;
  if (project.visibility === 'private') {
    return isOrgAdmin(user) && project.memberIds.includes(user.id);
  }
  if (isOrgAdmin(user)) return true;
  if (project.ownerTeamId) {
    const team = teams.find((t) => t.id === project.ownerTeamId);
    if (team && isTeamLead(user.id, team)) return true;
  }
  return false;
}

export function canViewChannel(user: UserProfile, channel: ChatChannel): boolean {
  return channel.memberIds.includes(user.id);
}

export function getChannelUnreadCount(channel: ChatChannel, userId: string): number {
  return channel.unreadByUser[userId] ?? 0;
}

export function getDmPartnerId(
  channel: ChatChannel,
  currentUserId: string
): string | undefined {
  if (channel.kind !== 'dm') return undefined;
  return channel.memberIds.find((id) => id !== currentUserId) ?? channel.dmUserId;
}

export function canViewEmail(user: UserProfile, email: EmailMessage): boolean {
  if (email.ownerId) {
    return email.ownerId === user.id;
  }
  const userEmail = user.email.toLowerCase();
  return (
    email.toEmail.toLowerCase() === userEmail ||
    email.fromEmail.toLowerCase() === userEmail
  );
}

export type CalendarEventVisibility = 'full' | 'busy' | 'hidden';

export function getCalendarEventVisibility(
  user: UserProfile,
  event: CalendarEvent,
  teams: Team[] = []
): CalendarEventVisibility {
  if (event.attendeeIds.includes(user.id)) return 'full';
  if (event.layer === 'rooms') {
    return user.orgRole !== 'guest' ? 'full' : 'hidden';
  }
  // External guests never see internal teammates' Free/Busy schedules
  if (user.orgRole === 'guest') return 'hidden';

  // Teammates sharing a Team can see masked Free/Busy availability without private event details
  const userTeams = teams.filter((t) => isTeamMember(user.id, t));
  const sharesTeamWithAttendee = userTeams.some((team) =>
    event.attendeeIds.some((attId) => isTeamMember(attId, team))
  );
  return sharesTeamWithAttendee ? 'busy' : 'hidden';
}

export function canViewCalendarEvent(
  user: UserProfile,
  event: CalendarEvent,
  teams: Team[] = []
): boolean {
  return getCalendarEventVisibility(user, event, teams) !== 'hidden';
}

export function canViewMeeting(
  user: UserProfile,
  meeting: MeetingRecord
): boolean {
  return (
    meeting.hostId === user.id || meeting.participantIds.includes(user.id)
  );
}

export function canViewApproval(
  user: UserProfile,
  approval: ApprovalRequest
): boolean {
  if (isOrgAdmin(user)) return true;
  if (approval.requesterId === user.id) return true;
  return approval.chain.some((step) => step.approverId === user.id);
}

export function isApprovalPendingForUser(
  user: UserProfile,
  approval: ApprovalRequest
): boolean {
  return (
    approval.status === 'pending' &&
    approval.chain.some(
      (step) => step.state === 'current' && step.approverId === user.id
    )
  );
}

export function canDecideApproval(
  user: UserProfile,
  approval: ApprovalRequest
): boolean {
  return isApprovalPendingForUser(user, approval);
}

export function canViewNotification(
  user: UserProfile,
  notification: InboxNotification
): boolean {
  // Fail-closed: notifications without an explicit recipientId are never exposed
  return Boolean(notification.recipientId) && notification.recipientId === user.id;
}

export function canViewCopilotSession(
  user: UserProfile,
  session: CopilotSession
): boolean {
  // Fail-closed: Copilot threads without an explicit ownerId are never exposed
  return Boolean(session.ownerId) && session.ownerId === user.id;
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
