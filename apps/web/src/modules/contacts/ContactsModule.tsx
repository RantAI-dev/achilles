import React, { useMemo, useState } from 'react';
import {
  Building2,
  Clock,
  Globe,
  Mail,
  MessageSquare,
  Search,
  Settings2,
  UserPlus,
  Users,
  UsersRound,
  Video,
} from 'lucide-react';
import { useAchilles, type ContactsTab } from '../../store/AchillesContext';
import { ManageTeamDialog } from '../../components/overlays/ManageTeamDialog';
import { Button } from '../../components/ui/button';
import { SpaceIcon } from '../../components/ui/SpaceIcon';
import { STATUS_LABELS, UserAvatar } from '../../components/ui/UserAvatar';
import { canManageTeam, canViewSpace } from '../../lib/permissions';

export const ContactsModule: React.FC = () => {
  const {
    currentUser,
    contactsTab,
    setContactsTab,
    departments,
    selectedDepartmentId,
    users,
    teams,
    spaces,
    groups,
    externalContacts,
    getUserById,
    openDmWithUser,
    openCreateGroupModal,
    openComposeMail,
    setActiveModule,
    setSelectedSpaceId,
    setDriveSection,
    setActiveAssetId,
    showToast,
  } = useAchilles();

  const [search, setSearch] = useState('');
  const [managingTeamId, setManagingTeamId] = useState<string | null>(null);

  const managingTeam = useMemo(
    () => (managingTeamId ? teams.find((t) => t.id === managingTeamId) ?? null : null),
    [managingTeamId, teams]
  );

  const filteredTeams = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return teams;
    return teams.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.handle.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q)
    );
  }, [teams, search]);

  const activeDept = departments.find((d) => d.id === selectedDepartmentId) ?? departments[0];

  const deptMembers = useMemo(() => {
    const base =
      selectedDepartmentId === 'dept-root'
        ? users
        : users.filter((u) => u.departmentId === selectedDepartmentId);
    const q = search.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.departmentName.toLowerCase().includes(q)
    );
  }, [users, selectedDepartmentId, search]);

  return (
    <div className="h-full flex flex-col bg-muted/25 overflow-hidden">
      {/* Flush h-14 Header Bar with Tabs + Search */}
      <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground hidden sm:block">
            Contacts
          </h1>
          <div className="flex items-center gap-1 rounded-md bg-muted/60 p-0.5">
            {(
              [
                { id: 'org', label: 'Org Chart', Icon: Building2 },
                { id: 'teams', label: 'Teams', Icon: Users },
                { id: 'groups', label: 'User Groups', Icon: UsersRound },
                { id: 'external', label: 'External Contacts', Icon: Globe },
              ] as { id: ContactsTab; label: string; Icon: React.FC<{ className?: string }> }[]
            ).map(({ id, label, Icon }) => (
              <button
                key={id}
                onClick={() => setContactsTab(id)}
                className={`inline-flex items-center gap-1.5 rounded-[5px] px-2.5 py-1 text-sm font-medium transition-colors duration-150 cursor-pointer ${
                  contactsTab === id
                    ? 'bg-background text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{label}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div className="relative">
            <Search className="h-4 w-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter contacts..."
              className="h-9 w-52 sm:w-56 rounded-md border border-input bg-background pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
            />
          </div>
          <Button variant="outline" size="md" onClick={() => openCreateGroupModal([])}>
            <UserPlus className="h-4 w-4" />
            New Group
          </Button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-6 pb-24">
        <div className="max-w-5xl mx-auto space-y-4">
          {contactsTab === 'org' && (
            <>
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

              <div className="rounded-lg border border-border bg-card overflow-hidden">
                <div className="divide-y divide-border">
                  {deptMembers.map((member) => {
                    const mgr = member.managerId ? getUserById(member.managerId) : null;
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
                              <span className="text-xs text-muted-foreground">{member.departmentName}</span>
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
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => openCreateGroupModal([member.id])}
                          >
                            <UserPlus className="h-3.5 w-3.5" />
                            New Group
                          </Button>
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

          {contactsTab === 'teams' && (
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

          {contactsTab === 'groups' && (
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

          {contactsTab === 'external' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Globe className="h-4 w-4 text-primary" />
                  <h2 className="text-base font-semibold text-foreground">
                    External Contacts (Workspace Guests &amp; Vendors)
                  </h2>
                </div>
                <span className="text-xs font-mono text-muted-foreground tabular-nums">
                  {externalContacts.length} external
                </span>
              </div>
              <div className="rounded-lg border border-border bg-card divide-y divide-border">
                {externalContacts.map((c) => (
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
