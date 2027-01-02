import { TeamIntake } from '../../../approvals/TeamIntake';
import { useAccess } from '../../../../api/AccessProvider';
import React, { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, CalendarDays, Link2, Layers, Pencil, Pin, PinOff, Plus } from 'lucide-react';
import { useAchilles } from '../../../../store/AchillesContext';
import { canManageTeam } from '../../../../lib/permissions';
import { useIsPhone } from '../../../../lib/phone';
import { Button } from '../../../../components/ui/button';
import { PageHeader } from '../../../../components/layout/PageHeader';
import { ManageTeamDialog } from '../../../../components/overlays/ManageTeamDialog';
import { PersonAvatar } from '../../../../components/profile/PersonAvatar';
import { teamMemberIds } from '../../../contacts/teamMembers';
import { TaskListTable } from '../../TaskListTable';
import { PhoneTaskGroupMenu, PhoneTaskList, usePhoneTaskGrouping } from '../../PhoneTaskList';
import type { ContextKey, WorkTeams } from '../contract';
import { LinkTeamDialog } from './LinkTeamDialog';
import { TeamCalendar } from './TeamCalendar';
import {
  AvatarStack,
  ContextGlyph,
  contextName,
  openPeopleTeamsDirectory,
  openRoster,
  PeopleDirectoryButton,
  useOpenPersonProfile,
} from './WorkTeamBits';
import { TeamTile } from '../TeamIcon';
import { useWorkPrefs } from '../../registryWork/useWorkPrefs';

interface TeamPageProps {
  workTeams: WorkTeams;
  onCreateWork: (defaults: { teamId?: string; projectId?: string; context?: ContextKey }) => void;
  onOpenWork?: (id: string) => void;
}

type TeamTab = 'work' | 'members' | 'contexts' | 'intake' | 'calendar';


function navigateTeamTab(workTeams: WorkTeams, teamId: string, tab: TeamTab, openOnly?: boolean) {
  workTeams.navigate({ kind: 'team', teamId, tab, ...(openOnly ? { openOnly } : {}) });
}

const tabClass = (active: boolean) =>
  `relative inline-flex h-10 shrink-0 items-center gap-1.5 px-1 text-[13px] font-medium transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 rounded-sm ${
    active ? 'text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground' : 'text-fg-2 hover:text-foreground'
  }`;

export const TeamPage: React.FC<TeamPageProps> = ({ workTeams, onCreateWork, onOpenWork }) => {
  const { customTypes } = useWorkPrefs().state;
  const {
    currentUser,
    users,
    teams: directoryTeams,
    projects,
    selectedTaskId,
    setSelectedTaskId,
    toggleTask,
    updateTask,
    getUserById,
    setActiveModule,
    setContactsTab,
  } = useAchilles();
  const openProfile = useOpenPersonProfile();
  const isPhone = useIsPhone();
  const intakeEnabled = useAccess().canAccess('approvals');
  const [phoneGrouping, setPhoneGrouping] = usePhoneTaskGrouping();
  const rawPage = workTeams.page;
  const page = rawPage?.kind === 'team' ? rawPage : null;
  const team = page ? directoryTeams.find((t) => t.id === page.teamId) : undefined;
  const [manageOpen, setManageOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);

  useEffect(() => {
    setManageOpen(false);
    setLinkOpen(false);
  }, [team?.id]);

  const tab: TeamTab = page?.tab === 'intake' && !intakeEnabled ? 'work' : page?.tab ?? 'work';
  const memberIds = useMemo(() => (team ? teamMemberIds(team) : []), [team]);
  const members = useMemo(
    () => memberIds.map((id) => users.find((u) => u.id === id)).filter((u): u is (typeof users)[number] => Boolean(u)),
    [memberIds, users]
  );
  const linked = useMemo(
    () => (team ? workTeams.links.filter((link) => link.teamId === team.id) : []),
    [team, workTeams.links]
  );
  const eligibleContexts = useMemo(
    () =>
      team
        ? workTeams.contexts.filter(
            (c) => !c.archived && c.canManage && !linked.some((link) => link.context === c.key)
          )
        : [],
    [team, workTeams.contexts, linked]
  );

  if (!page || !team) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-16 text-center">
        <p className="text-sm text-fg-2">This team is no longer available in People. It may have been removed or renamed.</p>
        <Button variant="outline" size="sm" onClick={() => openPeopleTeamsDirectory(setActiveModule, setContactsTab)}>
          People directory
        </Button>
      </div>
    );
  }

  const work = workTeams.work(team.id, workTeams.focus, page.openOnly);
  const focusContext = workTeams.focus ? workTeams.contexts.find((c) => c.key === workTeams.focus) : null;
  const pinned = workTeams.pinnedIds.includes(team.id);
  const lead = users.find((u) => u.id === team.leadId);
  const canManage = canManageTeam(currentUser, team);
  const projectDefault = focusContext?.key.startsWith('project:') ? focusContext.key.slice(8) : undefined;
  const goTab = (next: TeamTab) => navigateTeamTab(workTeams, team.id, next);

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <PageHeader title={team.name} leading={<TeamTile name={team.name} id={team.id} className="h-8 w-8 rounded-xl" />}>
        {isPhone && <PhoneTaskGroupMenu value={phoneGrouping} onChange={setPhoneGrouping} />}
        <Button size="sm" onClick={() => onCreateWork({ teamId: team.id, projectId: projectDefault, context: workTeams.focus ?? undefined })}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          New task
        </Button>
      </PageHeader>

      <div className="shrink-0 border-b border-border px-6 max-md:px-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2 text-xs text-fg-2">
          <AvatarStack ids={memberIds} users={users} />
          <span className="tabular-nums">
            {members.length} {members.length === 1 ? 'member' : 'members'}
            {lead ? ` · Led by ${lead.name}` : ''}
          </span>
          <button
            type="button"
            onClick={() => workTeams.togglePin(team.id)}
            aria-label={pinned ? `Unpin ${team.name}` : `Pin ${team.name}`}
            aria-pressed={pinned}
            title={pinned ? 'Unpin team' : 'Pin team'}
            className={`grid h-8 w-8 place-items-center rounded-md transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
              pinned ? 'bg-brand-soft text-brand-text' : 'text-fg-3 hover:bg-hover hover:text-foreground'
            }`}
          >
            {pinned ? <Pin className="h-3.5 w-3.5" aria-hidden="true" /> : <PinOff className="h-3.5 w-3.5" aria-hidden="true" />}
          </button>
          <PeopleDirectoryButton onClick={() => openPeopleTeamsDirectory(setActiveModule, setContactsTab)} className="ml-auto" />
        </div>
        <div role="tablist" aria-label="Team views" className="flex items-center gap-5 overflow-x-auto">
          <button type="button" role="tab" aria-selected={tab === 'work'} onClick={() => goTab('work')} className={tabClass(tab === 'work')}>
            Work
            <span aria-hidden="true" className="text-xs font-normal tabular-nums text-fg-3">{work.length}</span>
          </button>
          {intakeEnabled && (
            <button type="button" role="tab" aria-selected={tab === 'intake'} onClick={() => goTab('intake')} className={tabClass(tab === 'intake')}>
              Intake
            </button>
          )}
          <button type="button" role="tab" aria-selected={tab === 'calendar'} onClick={() => goTab('calendar')} className={tabClass(tab === 'calendar')}>
            <CalendarDays className="h-3.5 w-3.5" aria-hidden="true" />
            Calendar
          </button>
          <button type="button" role="tab" aria-selected={tab === 'members'} onClick={() => goTab('members')} className={tabClass(tab === 'members')}>
            Members
            <span aria-hidden="true" className="text-xs font-normal tabular-nums text-fg-3">{members.length}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'contexts'} onClick={() => goTab('contexts')} className={tabClass(tab === 'contexts')}>
            Contexts
            <span aria-hidden="true" className="text-xs font-normal tabular-nums text-fg-3">{linked.length}</span>
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto scroll-fade-y">
        {tab === 'intake' && <TeamIntake key={team.id} teamId={team.id} />}
        {tab === 'calendar' && (
          <div className="mx-auto w-full max-w-[1180px] px-6 py-4 max-md:px-4">
            <TeamCalendar workTeams={workTeams} team={team} onOpenWork={onOpenWork} />
          </div>
        )}
        {tab === 'work' && (
          <div className="mx-auto w-full max-w-[1180px] px-6 py-4 max-md:px-4">
            <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-fg-2">
              {focusContext ? (
                <>
                  <Layers className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
                  <span>
                    Work in <span className="font-medium text-foreground">{contextName(workTeams.contexts, workTeams.focus)}</span> by focus.
                  </span>
                  <button
                    type="button"
                    onClick={() => workTeams.setFocus(null)}
                    className="inline-flex h-7 items-center rounded-md px-1.5 text-xs font-medium text-primary transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    Clear focus
                  </button>
                </>
              ) : (
                <span>All contexts</span>
              )}
              {page.openOnly && (
                <>
                  <span className="text-fg-3" aria-hidden="true">
                    ·
                  </span>
                  <span>Open work only</span>
                  <button
                    type="button"
                    onClick={() => workTeams.navigate({ kind: 'team', teamId: team.id, tab: 'work' })}
                    className="inline-flex h-7 items-center rounded-md px-1.5 text-xs font-medium text-primary transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    Show all work
                  </button>
                </>
              )}
            </div>
            {work.length === 0 ? (
              <div className="flex flex-col items-center gap-2 py-16 text-center text-sm text-fg-3">
                <p>
                  {page.openOnly
                    ? `No open work for ${team.name}${focusContext ? ` in ${contextName(workTeams.contexts, workTeams.focus)}` : ''}.`
                    : focusContext
                      ? `No work for ${team.name} in ${contextName(workTeams.contexts, workTeams.focus)}.`
                      : `No work in ${team.name} yet.`}
                </p>
                {page.openOnly && (
                  <Button variant="outline" size="sm" onClick={() => workTeams.navigate({ kind: 'team', teamId: team.id, tab: 'work' })}>
                    Show all work
                  </Button>
                )}
                {focusContext && (
                  <Button variant="ghost" size="sm" onClick={() => workTeams.setFocus(null)}>
                    Clear focus
                  </Button>
                )}
              </div>
            ) : isPhone ? (
              <PhoneTaskList
                tasks={work}
                projects={projects}
                grouping={phoneGrouping}
                onOpen={setSelectedTaskId}
                onUpdate={updateTask}
                empty={`No work in ${team.name} yet.`}
              />
            ) : (
              <TaskListTable
                customTypes={customTypes}
                ariaLabel={`${team.name} work`}
                omitColumns={['type', 'points']}
                tasks={work}
                projects={projects}
                getUser={getUserById}
                selectedId={selectedTaskId}
                onOpen={setSelectedTaskId}
                onToggle={toggleTask}
                empty={`No work in ${team.name} yet.`}
              />
            )}
          </div>
        )}

        {tab === 'members' && (
          <div className="mx-auto w-full max-w-[880px] px-6 py-4 max-md:px-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
              <h2 className="text-[15px] font-semibold text-foreground">
                Directory members <span className="ml-1 text-xs font-normal tabular-nums text-fg-3">{members.length}</span>
              </h2>
              {canManage && (
                <Button variant="outline" size="sm" onClick={() => setManageOpen(true)}>
                  <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  Manage members
                </Button>
              )}
            </div>
            <p className="mt-3 text-xs leading-relaxed text-fg-3">
              Membership comes from People. Changes can affect access to team Spaces and team-visible projects; open work and local roles
              must be reassigned before removing a member.
            </p>
            {members.length === 0 ? (
              <p className="py-8 text-center text-sm text-fg-3">No directory members are visible for this team.</p>
            ) : (
              <ul aria-label="Directory members" className="mt-2 border-b border-border">
                {members.map((member) => (
                  <li key={member.id} className="flex items-center gap-3 border-b border-border px-2 py-2.5 last:border-b-0">
                    <button
                      type="button"
                      onClick={() => openProfile(member.id)}
                      className="inline-flex min-h-8 min-w-0 flex-1 items-center gap-2.5 rounded-md text-left text-sm font-medium text-foreground transition-colors duration-150 hover:text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <PersonAvatar userId={member.id} name={member.name} size="sm" />
                      <span className="truncate">{member.name}</span>
                    </button>
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        member.id === team.leadId ? 'bg-brand-soft text-brand-text' : 'bg-muted text-fg-2'
                      }`}
                    >
                      {member.id === team.leadId ? 'Team lead' : 'Member'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {tab === 'contexts' && (
          <div className="mx-auto w-full max-w-[880px] px-6 py-4 max-md:px-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
              <h2 className="text-[15px] font-semibold text-foreground">
                Products &amp; projects <span className="ml-1 text-xs font-normal tabular-nums text-fg-3">{linked.length}</span>
              </h2>
              {eligibleContexts.length > 0 && (
                <Button variant="outline" size="sm" onClick={() => setLinkOpen(true)}>
                  <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Link context
                </Button>
              )}
            </div>
            {linked.length === 0 ? (
              <p className="py-8 text-center text-sm text-fg-3">
                Independent team · No linked products or projects. This team can receive work directly.
              </p>
            ) : (
              <ul aria-label="Linked contexts" className="mt-2 border-b border-border">
                {linked.map((link) => {
                  const context = workTeams.contexts.find((c) => c.key === link.context);
                  if (!context) return null;
                  const myRole = link.roles[currentUser.id];
                  const contact = users.find((u) => u.id === link.contactId);
                  return (
                    <li key={link.context} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-2 py-3 last:border-b-0">
                      <button
                        type="button"
                        onClick={() => openRoster(workTeams, link.context)}
                        className="inline-flex min-h-8 min-w-0 items-center gap-2 rounded-md text-left text-sm font-medium text-foreground transition-colors duration-150 hover:text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <ContextGlyph context={context} />
                        <span className="truncate">{context.name}</span>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
                      </button>
                      <span className="min-w-0 flex-1 break-words text-xs text-fg-3">{link.responsibility}</span>
                      <span className="shrink-0 text-xs text-fg-2">
                        {myRole ? `You · ${myRole}` : contact ? contact.name : 'Contact needed'}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>

      <ManageTeamDialog team={team} open={manageOpen} onOpenChange={setManageOpen} />
      <LinkTeamDialog
        open={linkOpen}
        onOpenChange={setLinkOpen}
        workTeams={workTeams}
        directoryTeams={directoryTeams}
        users={users}
        mode="create"
        teamId={team.id}
        contextOptions={eligibleContexts}
      />
    </div>
  );
};
