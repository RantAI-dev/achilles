import React, { useMemo, useState } from 'react';
import {
  MessageSquare,
  Plus,
  Settings2,
  Users,
  UsersRound,
} from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useExternalContacts } from '../../api/queries/useContacts';
import { chatNav } from '../chat/state/chatNav';
import { useGuestCollaboratorIds } from '../chat/useGuestCollaboratorIds';
import { useAchilles } from '../../store/AchillesContext';
import { ManageTeamDialog } from '../../components/overlays/ManageTeamDialog';
import { Button } from '../../components/ui/button';
import { SearchInput } from '../../components/ui/SearchInput';
import { SpaceIcon } from '../../components/ui/SpaceIcon';
import { UserAvatar } from '../../components/ui/UserAvatar';
import {
  canManageTeam,
  canViewAgent,
  canViewSpace,
} from '../../lib/permissions';
import { ContactsAgentsTab, InlineAgentsSearch } from './ContactsAgentsTab';
import { effectiveContactsTab } from './contactsAccess';
import { ExternalContactsTab, filterExternalContacts } from './ExternalContactsTab';
import { OrgContactsTab } from './OrgContactsTab';

export const ContactsModule: React.FC = () => {
  const {
    currentUser,
    contactsTab,
    departments,
    selectedDepartmentId,
    users,
    projects,
    teams,
    spaces,
    groups,
    agents,
    getUserById,
    setAppMode,
    setActiveModule,
    setSelectedSpaceId,
    setDriveSection,
    setActiveAssetId,
  } = useAchilles();
  const { canAccess } = useAccess();

  const [search, setSearch] = useState('');
  const [managingTeamId, setManagingTeamId] = useState<string | null>(null);

  const isGuest = currentUser.orgRole === 'guest';
  const effectiveTab = effectiveContactsTab(contactsTab, isGuest, canAccess);
  const showDepartments = canAccess('contacts.departments');
  const showPresence = canAccess('presence');
  const showWorkspace = canAccess('workspace');
  const showAgents = canAccess('agents');
  const showChat = canAccess('chat');

  const { data: externalContacts = [] } = useExternalContacts(undefined, {
    enabled: canAccess('contacts') && !isGuest,
  });

  const managingTeam = useMemo(
    () => (managingTeamId ? teams.find((t) => t.id === managingTeamId) ?? null : null),
    [managingTeamId, teams]
  );

  const guestCollaboratorIds = useGuestCollaboratorIds();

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
      !showDepartments || (activeDept && !activeDept.parentId) || guestCollaboratorIds
        ? internalUsers
        : internalUsers.filter((u) => u.departmentId === selectedDepartmentId);
    const q = search.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        (showDepartments && u.departmentName.toLowerCase().includes(q))
    );
  }, [users, selectedDepartmentId, activeDept, search, guestCollaboratorIds, showDepartments]);

  const visibleExternalCount = useMemo(
    () => (isGuest ? 0 : filterExternalContacts(externalContacts, search).length),
    [isGuest, externalContacts, search]
  );

  const viewablePublishedAgents = useMemo(
    () =>
      showAgents
        ? agents.filter(
            (a) => a.status === 'published' && canViewAgent(currentUser, a, teams, projects)
          )
        : [],
    [showAgents, agents, currentUser, teams, projects]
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
            : visibleExternalCount;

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
            placeholder={
              effectiveTab === 'agents'
                ? 'Search AI agents...'
                : showAgents
                  ? 'Search contacts & AI agents...'
                  : 'Search contacts...'
            }
            className="w-52 sm:w-56"
          />
          {!isGuest && showChat && (
            <Button
              variant="default"
              size="md"
              onClick={() => { setAppMode('prototype'); setActiveModule('chat'); chatNav.openGroupDialog([]); }}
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
            <OrgContactsTab
              isGuest={isGuest}
              activeDept={activeDept}
              deptMembers={deptMembers}
              search={search}
            />
          )}

          {effectiveTab === 'teams' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Users className="h-4 w-4 text-primary" />
                  <h2 className="text-base font-semibold text-foreground">Organization Teams</h2>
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
                    const showSpaceButton = Boolean(
                      showWorkspace && defaultSpace && canViewLinkedSpace
                    );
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
                              <UserAvatar user={lead} size="xs" showPresence={showPresence} />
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
                            {showSpaceButton && defaultSpace && (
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
                                <SpaceIcon
                                  icon={defaultSpace.icon}
                                  className="h-3.5 w-3.5 shrink-0"
                                />
                                <span className="truncate">{defaultSpace.name}</span>
                              </Button>
                            )}

                            {canManage && (
                              <Button
                                variant="default"
                                size="sm"
                                className={showSpaceButton ? 'shrink-0' : 'w-full'}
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
                  <h2 className="text-base font-semibold text-foreground">
                    Cross-Department User Groups
                  </h2>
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
                      <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                        {g.description}
                      </p>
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
                        onClick={() => { setAppMode('prototype'); setActiveModule('chat'); chatNav.openGroupDialog(g.memberIds); }}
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

          {effectiveTab === 'external' && <ExternalContactsTab search={search} />}

          {effectiveTab === 'agents' && (
            <ContactsAgentsTab
              agents={filteredAgents}
              search={search}
              isGuest={isGuest}
              guestCollaboratorIds={guestCollaboratorIds}
            />
          )}

          {showAgents &&
            effectiveTab !== 'agents' &&
            search.trim().length > 0 &&
            filteredAgents.length > 0 && <InlineAgentsSearch agents={filteredAgents} />}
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
