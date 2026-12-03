import React, { useMemo, useState } from 'react';
import {
  Bot,
  Building2,
  Clock,
  Globe,
  Mail,
  MessageSquare,
  Plus,
  Settings2,
  UserPlus,
  Users,
  UsersRound,
  Video,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { AgentVisibility } from '../../types/achilles';
import { ManageTeamDialog } from '../../components/overlays/ManageTeamDialog';
import { AgentAvatar } from '../../components/ui/AgentAvatar';
import { Button } from '../../components/ui/button';
import { SearchInput } from '../../components/ui/SearchInput';
import { SpaceIcon } from '../../components/ui/SpaceIcon';
import { STATUS_LABELS, UserAvatar } from '../../components/ui/UserAvatar';
import {
  canManageAgent,
  canManageTeam,
  canViewAgent,
  canViewProject,
  canViewSpace,
  getCollaboratorIdsForGuest,
} from '../../lib/permissions';

const AGENT_VISIBILITY_LABEL: Record<AgentVisibility, string> = {
  organization: 'Organization',
  team: 'Team',
  project: 'Project',
  personal: 'Personal',
};

export const ContactsModule: React.FC = () => {
  const {
    currentUser,
    contactsTab,
    setContactsTab,
    departments,
    selectedDepartmentId,
    users,
    channels,
    projects,
    teams,
    spaces,
    groups,
    agents,
    externalContacts,
    getUserById,
    openDmWithUser,
    openCreateGroupModal,
    openComposeMail,
    openAgent,
    openOrCreateAgentDm,
    setActiveModule,
    setSelectedSpaceId,
    setDriveSection,
    setActiveAssetId,
    showToast,
  } = useAchilles();

  const [search, setSearch] = useState('');
  const [managingTeamId, setManagingTeamId] = useState<string | null>(null);

  const isGuest = currentUser.orgRole === 'guest';
  const effectiveTab =
    isGuest && (contactsTab === 'teams' || contactsTab === 'groups')
      ? 'org'
      : contactsTab;

  const managingTeam = useMemo(
    () => (managingTeamId ? teams.find((t) => t.id === managingTeamId) ?? null : null),
    [managingTeamId, teams]
  );

  const guestCollaboratorIds = useMemo(
    () =>
      isGuest
        ? getCollaboratorIdsForGuest(currentUser, channels, projects, spaces, teams)
        : null,
    [isGuest, currentUser, channels, projects, spaces, teams]
  );

  const filteredTeams = useMemo(() => {
    if (isGuest) return [];
    const q = search.trim().toLowerCase();
    if (!q) return teams;
    return teams.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.handle.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q)
    );
  }, [teams, search, isGuest]);

  const activeDept = departments.find((d) => d.id === selectedDepartmentId) ?? departments[0];

  const deptMembers = useMemo(() => {
    const internalUsers = users.filter((u) => {
      if (u.orgRole === 'guest') return false;
      if (guestCollaboratorIds) return guestCollaboratorIds.has(u.id);
      return true;
    });
    const base =
      (activeDept && !activeDept.parentId) || guestCollaboratorIds
        ? internalUsers
        : internalUsers.filter((u) => u.departmentId === selectedDepartmentId);
    const q = search.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.departmentName.toLowerCase().includes(q)
    );
  }, [users, selectedDepartmentId, activeDept, search, guestCollaboratorIds]);

  const visibleExternalContacts = useMemo(() => {
    const domain = currentUser.email.split('@')[1]?.toLowerCase();
    const base = isGuest
      ? externalContacts.filter(
          (c) =>
            c.email.toLowerCase() === currentUser.email.toLowerCase() ||
            (domain ? c.email.toLowerCase().endsWith(`@${domain}`) : false)
        )
      : externalContacts;
    const q = search.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.company.toLowerCase().includes(q) ||
        c.email.toLowerCase().includes(q) ||
        c.role.toLowerCase().includes(q)
    );
  }, [isGuest, externalContacts, currentUser.email, search]);

  const viewablePublishedAgents = useMemo(
    () =>
      agents.filter(
        (a) => a.status === 'published' && canViewAgent(currentUser, a, teams, projects)
      ),
    [agents, currentUser, teams, projects]
  );

  const filteredAgents = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return viewablePublishedAgents;
    return viewablePublishedAgents.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.handle.toLowerCase().includes(q) ||
        a.tagline.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q)
    );
  }, [viewablePublishedAgents, search]);

  const sectionTitle =
    effectiveTab === 'agents'
      ? 'AI Agents'
      : effectiveTab === 'org'
        ? isGuest
          ? 'Shared Collaborators'
          : 'Org Chart'
        : effectiveTab === 'teams'
          ? 'Teams'
          : effectiveTab === 'groups'
            ? 'User Groups'
            : isGuest
              ? 'My Organization'
              : 'External Contacts';

  const sectionCount =
    effectiveTab === 'agents'
      ? filteredAgents.length
      : effectiveTab === 'org'
        ? deptMembers.length
        : effectiveTab === 'teams'
          ? filteredTeams.length
          : effectiveTab === 'groups'
            ? groups.length
            : visibleExternalContacts.length;

  return (
    <div className="h-full flex flex-col bg-muted/25 overflow-hidden">
      {/* Flush h-14 Header Bar */}
      <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-4 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
            {sectionTitle}
          </h1>
          <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
            {sectionCount}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder={effectiveTab === 'agents' ? 'Search AI agents...' : 'Search contacts & AI agents...'}
            className="w-52 sm:w-56"
          />
          {!isGuest && (
            <Button
              variant="default"
              size="md"
              onClick={() => openCreateGroupModal([])}
              className="shrink-0"
            >
              <Plus className="h-4 w-4" />
              <span>New Group Chat</span>
            </Button>
          )}
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-6 pb-24">
        <div className="max-w-5xl mx-auto space-y-4">
          {effectiveTab === 'org' && (
            <>
              {isGuest ? (
                <div className="rounded-lg border border-border bg-card p-4 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="h-10 w-10 rounded-md bg-amber-500/10 border border-amber-500/25 flex items-center justify-center">
                      <Users className="h-5 w-5 text-amber-600 dark:text-amber-400" />
                    </div>
                    <div>
                      <h2 className="text-base font-semibold text-foreground">
                        Shared Project Collaborators
                      </h2>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        Only workspace members who share a channel, project, or Space with you are visible here.
                      </p>
                    </div>
                  </div>
                  <span className="rounded-md bg-amber-500/10 border border-amber-500/25 px-2.5 py-1 text-xs font-medium text-amber-700 dark:text-amber-300">
                    External Guest Scope
                  </span>
                </div>
              ) : (
                <div className="rounded-lg border border-border bg-card p-4 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="h-10 w-10 rounded-md bg-primary/10 border border-primary/20 flex items-center justify-center">
                      <Building2 className="h-5 w-5 text-primary" />
                    </div>
                    <div>
                      <h2 className="text-base font-semibold text-foreground">{activeDept.name}</h2>
                      <p className="text-xs text-muted-foreground tabular-nums mt-0.5">
                        Department Head:{' '}
                        <strong className="text-foreground">{getUserById(activeDept.headId).name}</strong> ·{' '}
                        {activeDept.memberCount} org seats · Calendar-synced presence
                      </p>
                    </div>
                  </div>
                  <span className="rounded-md bg-emerald-500/10 border border-emerald-500/25 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                    Synced Team Directory
                  </span>
                </div>
              )}

              <div className="rounded-lg border border-border bg-card overflow-hidden">
                <div className="divide-y divide-border">
                  {deptMembers.map((member) => {
                    const mgr = !isGuest && member.managerId ? getUserById(member.managerId) : null;
                    return (
                      <div
                        key={member.id}
                        className="px-4 py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 hover:bg-muted/35 transition-colors"
                      >
                        <div className="flex items-start sm:items-center gap-3 min-w-0">
                          <UserAvatar user={member} size="md" showPresence />
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <h3 className="text-sm font-semibold text-foreground">{member.name}</h3>
                              <span className="rounded border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-muted-foreground">
                                {STATUS_LABELS[member.status]}
                              </span>
                              {!isGuest && (
                                <span className="text-xs text-muted-foreground">{member.departmentName}</span>
                              )}
                            </div>
                            <p className="text-xs text-muted-foreground mt-0.5">
                              {member.role} · <span className="font-mono">{member.email}</span>
                            </p>
                            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
                              <span className="inline-flex items-center gap-1">
                                <Clock className="h-3.5 w-3.5" />
                                {member.workingHours} · {member.timezone}
                              </span>
                              {mgr && (
                                <span>
                                  Reports to: <strong className="text-foreground">{mgr.name}</strong>
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => openDmWithUser(member.id)}
                          >
                            <MessageSquare className="h-3.5 w-3.5" />
                            Message
                          </Button>
                          {!isGuest && (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => openCreateGroupModal([member.id])}
                            >
                              <UserPlus className="h-3.5 w-3.5" />
                              <span>New Group Chat</span>
                            </Button>
                          )}
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => openComposeMail(member.email)}
                          >
                            <Mail className="h-3.5 w-3.5" />
                            Email
                          </Button>
                          <Button
                            variant="default"
                            size="sm"
                            onClick={() => {
                              setActiveModule('meetings');
                              showToast(
                                'Starting instant meeting',
                                `Inviting ${member.name} to verified Achilles room.`,
                                'info'
                              );
                            }}
                          >
                            <Video className="h-3.5 w-3.5" />
                            Meet
                          </Button>
                        </div>
                      </div>
                    );
                  })}

                  {deptMembers.length === 0 && (
                    <div className="py-10 text-center text-sm text-muted-foreground">
                      No contacts match &ldquo;{search}&rdquo;.
                    </div>
                  )}
                </div>
              </div>
            </>
          )}

          {effectiveTab === 'teams' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Users className="h-4 w-4 text-primary" />
                  <h2 className="text-base font-semibold text-foreground">
                    Organization Teams
                  </h2>
                </div>
                <span className="text-xs font-mono text-muted-foreground tabular-nums">
                  {filteredTeams.length} {filteredTeams.length === 1 ? 'team' : 'teams'}
                </span>
              </div>

              {filteredTeams.length === 0 ? (
                <div className="rounded-lg border border-border bg-card py-12 text-center text-sm text-muted-foreground">
                  No teams match &ldquo;{search}&rdquo;.
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
                  {filteredTeams.map((team) => {
                    const lead = getUserById(team.leadId);
                    const defaultSpace = team.defaultSpaceId
                      ? spaces.find((s) => s.id === team.defaultSpaceId) ?? null
                      : null;
                    const canViewLinkedSpace = defaultSpace
                      ? canViewSpace(currentUser, defaultSpace, teams)
                      : false;
                    const canManage = canManageTeam(currentUser, team);
                    const isMember =
                      team.leadId === currentUser.id || team.memberIds.includes(currentUser.id);

                    return (
                      <div
                        key={team.id}
                        className="rounded-lg border border-border bg-card p-4 flex flex-col justify-between gap-3.5"
                      >
                        <div className="space-y-2">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="font-mono text-xs font-semibold text-primary">
                                  @{team.handle}
                                </span>
                                {team.leadId === currentUser.id ? (
                                  <span className="rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                                    You Lead
                                  </span>
                                ) : isMember ? (
                                  <span className="rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                    Member
                                  </span>
                                ) : null}
                              </div>
                              <h3 className="text-sm font-semibold text-foreground mt-0.5 truncate">
                                {team.name}
                              </h3>
                            </div>
                            <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-[11px] font-mono text-muted-foreground tabular-nums shrink-0">
                              {team.memberIds.length}{' '}
                              {team.memberIds.length === 1 ? 'member' : 'members'}
                            </span>
                          </div>

                          <p className="text-xs text-muted-foreground leading-relaxed line-clamp-2">
                            {team.description || 'Cross-functional team.'}
                          </p>
                        </div>

                        <div className="pt-3 border-t border-border space-y-3">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <UserAvatar user={lead} size="xs" showPresence />
                              <span className="text-xs text-muted-foreground truncate">
                                Lead: <strong className="font-medium text-foreground">{lead.name}</strong>
                              </span>
                            </div>

                            <div className="flex -space-x-1.5 shrink-0">
                              {team.memberIds.slice(0, 4).map((uid) => (
                                <UserAvatar key={uid} user={getUserById(uid)} size="xs" />
                              ))}
                              {team.memberIds.length > 4 && (
                                <span className="h-6 w-6 rounded-full border border-background bg-muted text-[10px] font-mono font-medium text-muted-foreground inline-flex items-center justify-center tabular-nums">
                                  +{team.memberIds.length - 4}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center gap-2">
                            {defaultSpace && canViewLinkedSpace && (
                              <Button
                                variant="outline"
                                size="sm"
                                className="flex-1 min-w-0"
                                onClick={() => {
                                  setSelectedSpaceId(defaultSpace.id);
                                  setDriveSection('wiki');
                                  setActiveAssetId(null);
                                  setActiveModule('workspace');
                                }}
                              >
                                <SpaceIcon icon={defaultSpace.icon} className="h-3.5 w-3.5 shrink-0" />
                                <span className="truncate">{defaultSpace.name}</span>
                              </Button>
                            )}

                            {canManage && (
                              <Button
                                variant="default"
                                size="sm"
                                className={defaultSpace && canViewLinkedSpace ? 'shrink-0' : 'w-full'}
                                onClick={() => setManagingTeamId(team.id)}
                              >
                                <Settings2 className="h-3.5 w-3.5" />
                                <span>Manage Team</span>
                              </Button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {effectiveTab === 'groups' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <UsersRound className="h-4 w-4 text-primary" />
                  <h2 className="text-base font-semibold text-foreground">Cross-Department User Groups</h2>
                </div>
                <span className="text-xs font-mono text-muted-foreground tabular-nums">
                  {groups.length} groups
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
                {groups.map((g) => (
                  <div
                    key={g.id}
                    className="rounded-lg border border-border bg-card p-4 flex flex-col justify-between gap-3"
                  >
                    <div>
                      <span className="font-mono text-xs font-semibold text-primary">
                        {g.handle}
                      </span>
                      <h3 className="text-sm font-semibold text-foreground mt-0.5">{g.name}</h3>
                      <p className="text-xs text-muted-foreground mt-1 leading-relaxed">{g.description}</p>
                    </div>
                    <div className="pt-3 border-t border-border space-y-2.5">
                      <div className="flex items-center justify-between">
                        <div className="flex -space-x-1.5">
                          {g.memberIds.map((uid) => (
                            <UserAvatar key={uid} user={getUserById(uid)} size="xs" />
                          ))}
                        </div>
                        <span className="text-xs font-mono text-muted-foreground tabular-nums">
                          {g.memberIds.length} members
                        </span>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        className="w-full"
                        onClick={() => openCreateGroupModal(g.memberIds)}
                      >
                        <MessageSquare className="h-3.5 w-3.5" />
                        Start Group Chat
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {effectiveTab === 'external' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Globe className="h-4 w-4 text-primary" />
                  <h2 className="text-base font-semibold text-foreground">
                    {isGuest
                      ? 'My External Organization'
                      : 'External Contacts (Workspace Guests & Vendors)'}
                  </h2>
                </div>
                <span className="text-xs font-mono text-muted-foreground tabular-nums">
                  {visibleExternalContacts.length} external
                </span>
              </div>
              <div className="rounded-lg border border-border bg-card divide-y divide-border">
                {visibleExternalContacts.length === 0 ? (
                  <div className="py-10 text-center text-sm text-muted-foreground">
                    No external contacts match &ldquo;{search}&rdquo;.
                  </div>
                ) : (
                  visibleExternalContacts.map((c) => (
                    <div key={c.id} className="p-4 flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <p className="text-sm font-semibold text-foreground">{c.name}</p>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          {c.role} · <strong className="text-foreground">{c.company}</strong>
                        </p>
                        <p className="text-xs font-mono text-muted-foreground mt-0.5">{c.email}</p>
                      </div>
                      <div className="flex items-center gap-2.5">
                        <span className="rounded-md bg-amber-500/10 border border-amber-500/25 px-2.5 py-1 text-xs font-medium text-amber-700 dark:text-amber-300 tabular-nums">
                          {c.sharedAssetsCount} Shared Guest Assets
                        </span>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => openComposeMail(c.email)}
                        >
                          <Mail className="h-3.5 w-3.5" />
                          Email
                        </Button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {effectiveTab === 'agents' && (
            <div className="rounded-lg border border-border bg-card overflow-hidden">
              <div className="divide-y divide-border">
                {filteredAgents.length === 0 ? (
                  <div className="py-12 px-6 text-center space-y-1.5">
                    <Bot className="h-7 w-7 mx-auto text-muted-foreground/70" />
                    <p className="text-sm font-medium text-foreground">
                      {search.trim()
                        ? `No AI agents match “${search}”`
                        : 'No AI agents available'}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Agents available to {currentUser.name} appear here.
                    </p>
                  </div>
                ) : (
                  filteredAgents.map((agent) => {
                    const scopeLabel = AGENT_VISIBILITY_LABEL[agent.visibility];
                    const canManage = !isGuest && canManageAgent(currentUser, agent, teams);
                    const ownerVisible =
                      !isGuest || Boolean(guestCollaboratorIds?.has(agent.ownerId));
                    const owner = ownerVisible ? getUserById(agent.ownerId) : null;
                    const ownerTeam =
                      !isGuest && agent.ownerTeamId
                        ? teams.find((t) => t.id === agent.ownerTeamId) ?? null
                        : null;
                    const scopedProject = agent.projectId
                      ? projects.find(
                          (p) =>
                            p.id === agent.projectId &&
                            p.status !== 'archived' &&
                            canViewProject(currentUser, p, teams)
                        ) ?? null
                      : null;
                    const boundSpaces = agent.knowledgeSpaceIds
                      .map((sid) => spaces.find((s) => s.id === sid))
                      .filter((s): s is NonNullable<typeof s> => Boolean(s))
                      .filter((s) => canViewSpace(currentUser, s, teams));
                    const boundProjects = agent.knowledgeProjectIds
                      .map((pid) => projects.find((p) => p.id === pid))
                      .filter((p): p is NonNullable<typeof p> => Boolean(p))
                      .filter(
                        (p) =>
                          p.status !== 'archived' && canViewProject(currentUser, p, teams)
                      );
                    const totalSources = boundSpaces.length + boundProjects.length;
                    const sourcesText =
                      totalSources > 0
                        ? `${totalSources} ${totalSources === 1 ? 'source' : 'sources'}`
                        : agent.visibility === 'personal'
                          ? 'My Drive'
                          : 'Workspace';
                    const metaParts = [
                      owner ? `Owner: ${owner.name}` : null,
                      ownerTeam
                        ? ownerTeam.name
                        : scopedProject
                          ? `${scopedProject.key} · ${scopedProject.name}`
                          : scopeLabel,
                      sourcesText,
                      agent.autonomyMode === 'hitl-confirm' ? 'Ask before write' : 'Read-only',
                    ].filter((part): part is string => Boolean(part));

                    return (
                      <div
                        key={agent.id}
                        className="px-4 py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 hover:bg-muted/35 transition-colors"
                      >
                        <div className="flex items-start sm:items-center gap-3 min-w-0">
                          <AgentAvatar
                            icon={agent.icon}
                            tone={agent.accentTone}
                            size="md"
                          />
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <h3 className="text-sm font-semibold text-foreground truncate">
                                {agent.name}
                              </h3>
                              <span className="text-xs font-mono text-muted-foreground">
                                @{agent.handle}
                              </span>
                            </div>
                            <p className="text-xs text-muted-foreground mt-0.5 line-clamp-1">
                              {agent.tagline}
                            </p>
                            <p className="text-xs text-muted-foreground mt-1 truncate">
                              {metaParts.join(' · ')}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => openOrCreateAgentDm(agent.id)}
                          >
                            <MessageSquare className="h-3.5 w-3.5" />
                            Message
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => openAgent(agent.id, 'playground')}
                          >
                            Open
                          </Button>
                          {canManage && (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => openAgent(agent.id, 'studio')}
                            >
                              <Settings2 className="h-3.5 w-3.5" />
                              Configure
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {effectiveTab !== 'agents' && search.trim().length > 0 && filteredAgents.length > 0 && (
            <div className="space-y-2.5 pt-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-semibold text-foreground">
                    AI Agents
                  </h2>
                  <span className="rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-mono tabular-nums text-muted-foreground">
                    {filteredAgents.length}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setContactsTab('agents')}
                  className="text-xs font-medium text-primary hover:underline cursor-pointer"
                >
                  View all
                </button>
              </div>
              <div className="rounded-lg border border-border bg-card divide-y divide-border">
                {filteredAgents.map((agent) => (
                  <div
                    key={agent.id}
                    className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-muted/35 transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <AgentAvatar icon={agent.icon} tone={agent.accentTone} size="sm" />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-semibold text-foreground truncate">
                            {agent.name}
                          </span>
                          <span className="text-xs font-mono text-muted-foreground">
                            @{agent.handle}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            · {AGENT_VISIBILITY_LABEL[agent.visibility]}
                          </span>
                        </div>
                        <p className="text-xs text-muted-foreground truncate mt-0.5">
                          {agent.tagline}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => openOrCreateAgentDm(agent.id)}
                      >
                        <MessageSquare className="h-3.5 w-3.5" />
                        Message
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => openAgent(agent.id, 'playground')}
                      >
                        Open
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      <ManageTeamDialog
        team={managingTeam}
        open={Boolean(managingTeam)}
        onOpenChange={(open) => {
          if (!open) setManagingTeamId(null);
        }}
      />
    </div>
  );
};
