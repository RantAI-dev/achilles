import { TeamIntake } from '../../../approvals/TeamIntake';
import { useAccess } from '../../../../api/AccessProvider';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarDays, Layers, MoreHorizontal, PanelRight, Pin, Plus, UsersRound } from 'lucide-react';
import { useAchilles } from '../../../../store/AchillesContext';
import { canManageTeam } from '../../../../lib/permissions';
import { useIsPhone } from '../../../../lib/phone';
import { Button } from '../../../../components/ui/button';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../../../components/ui/menu';
import { Tooltip } from '../../../../components/ui/tooltip';
import { ManageTeamDialog } from '../../../../components/overlays/ManageTeamDialog';
import { teamMemberIds } from '../../../contacts/teamMembers';
import { TaskListTable } from '../../TaskListTable';
import { PhoneTaskGroupMenu, PhoneTaskList, usePhoneTaskGrouping } from '../../PhoneTaskList';
import type { ContextKey, WorkTeams } from '../contract';
import { LinkTeamDialog } from './LinkTeamDialog';
import { TeamCalendar } from './TeamCalendar';
import { AvatarStack, contextName, openPeopleTeamsDirectory } from './WorkTeamBits';
import { TeamDetailsPanel } from './TeamDetailsPanel';
import { TeamTile } from '../TeamIcon';
import { useWorkPrefs } from '../../registryWork/useWorkPrefs';
import { isOpen } from '../../connectedWork/itemRules';

interface TeamPageProps {
  workTeams: WorkTeams;
  onCreateWork: (defaults: { teamId?: string; projectId?: string; context?: ContextKey }) => void;
  onOpenWork?: (id: string) => void;
}

type TeamTab = 'work' | 'intake' | 'calendar';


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
  const isPhone = useIsPhone();
  const intakeEnabled = useAccess().canAccess('approvals');
  const [phoneGrouping, setPhoneGrouping] = usePhoneTaskGrouping();
  const rawPage = workTeams.page;
  const page = rawPage?.kind === 'team' ? rawPage : null;
  const team = page ? directoryTeams.find((t) => t.id === page.teamId) : undefined;
  const [manageOpen, setManageOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  // Members and projects moved from tabs into the details panel; old links to those tabs open it.
  const linkedToDetails = page?.tab === 'members' || page?.tab === 'contexts';
  const [detailsOpen, setDetailsOpen] = useState(linkedToDetails);
  const detailsButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setManageOpen(false);
    setLinkOpen(false);
  }, [team?.id]);

  useEffect(() => {
    if (linkedToDetails) setDetailsOpen(true);
  }, [linkedToDetails, team?.id]);

  // One side panel at a time: opening work closes the team's details.
  useEffect(() => {
    if (selectedTaskId) setDetailsOpen(false);
  }, [selectedTaskId]);

  const rawTab = page?.tab === 'intake' && !intakeEnabled ? 'work' : page?.tab ?? 'work';
  const tab: TeamTab = rawTab === 'members' || rawTab === 'contexts' ? 'work' : rawTab;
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
  const openCount = work.filter(isOpen).length;
  const lead = users.find((u) => u.id === team.leadId);
  const canManage = canManageTeam(currentUser, team);
  const projectDefault = focusContext?.key.startsWith('project:') ? focusContext.key.slice(8) : undefined;
  const goTab = (next: TeamTab) => navigateTeamTab(workTeams, team.id, next);

  const toggleDetails = () => {
    setDetailsOpen((open) => !open);
    setSelectedTaskId(null);
  };
  // Closing from the panel (its line, Esc, Back) gives the focus back to the team's name.
  const closeDetails = () => {
    setDetailsOpen(false);
    requestAnimationFrame(() => detailsButton.current?.focus({ preventScroll: true }));
  };
  const openPeople = () => openPeopleTeamsDirectory(setActiveModule, setContactsTab);

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <div className="shrink-0 px-6 pt-4 max-md:px-4">
        <div className="flex items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <button
              ref={detailsButton}
              type="button"
              onClick={toggleDetails}
              aria-expanded={detailsOpen}
              aria-label={`${team.name} details`}
              className="-ml-1 inline-flex h-9 min-w-0 items-center gap-2.5 rounded-lg pl-1 pr-2 transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <TeamTile name={team.name} id={team.id} className="h-7 w-7 rounded-lg" />
              <h1 className="truncate text-lg font-semibold tracking-[-0.02em] text-foreground">{team.name}</h1>
              <span className="text-[13px] tabular-nums text-fg-3">{openCount}</span>
            </button>
            <button
              type="button"
              onClick={toggleDetails}
              aria-label={`${members.length} ${members.length === 1 ? 'member' : 'members'}${lead ? `, led by ${lead.name}` : ''}`}
              className="inline-flex h-8 items-center rounded-full px-1.5 transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <AvatarStack ids={memberIds} users={users} />
            </button>
          </div>
          <TeamMoreMenu
            pinned={pinned}
            detailsOpen={detailsOpen}
            onDetails={toggleDetails}
            onPin={() => workTeams.togglePin(team.id)}
            onPeople={openPeople}
          />
          {isPhone && <PhoneTaskGroupMenu value={phoneGrouping} onChange={setPhoneGrouping} />}
          <Button size="sm" className="h-8" onClick={() => onCreateWork({ teamId: team.id, projectId: projectDefault, context: workTeams.focus ?? undefined })}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            New work
          </Button>
        </div>
        <div role="tablist" aria-label="Team views" className="mt-1 flex items-center gap-5 border-b border-border">
          <button type="button" role="tab" aria-selected={tab === 'work'} onClick={() => goTab('work')} className={tabClass(tab === 'work')}>
            Work
            <span aria-hidden="true" className="text-xs font-normal tabular-nums text-fg-3">{work.length}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'calendar'} onClick={() => goTab('calendar')} className={tabClass(tab === 'calendar')}>
            <CalendarDays className="h-3.5 w-3.5" aria-hidden="true" />
            Calendar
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

      </div>

    </div>
      {detailsOpen && (
        <TeamDetailsPanel
          team={team}
          workTeams={workTeams}
          members={members}
          users={users}
          currentUserId={currentUser.id}
          canManage={canManage}
          canLink={eligibleContexts.length > 0}
          onManage={() => setManageOpen(true)}
          onLink={() => setLinkOpen(true)}
          onOpenPeople={openPeople}
          onClose={closeDetails}
        />
      )}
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

/** ⋯ beside New work: the team's details, pinning and its People page. */
const TeamMoreMenu: React.FC<{
  pinned: boolean;
  detailsOpen: boolean;
  onDetails: () => void;
  onPin: () => void;
  onPeople: () => void;
}> = ({ pinned, detailsOpen, onDetails, onPin, onPeople }) => (
  <MenuRoot>
    <Tooltip content="Team options" side="bottom">
      <MenuTrigger
        aria-label="Team options"
        className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <MoreHorizontal className="h-4 w-4" />
      </MenuTrigger>
    </Tooltip>
    <MenuContent side="bottom" align="end" className="min-w-48">
      <MenuItem onClick={onDetails}>
        <PanelRight className="h-4 w-4 text-fg-2" />
        {detailsOpen ? 'Hide team details' : 'Team details'}
      </MenuItem>
      <MenuItem onClick={onPin}>
        <Pin className="h-4 w-4 text-fg-2" />
        {pinned ? 'Unpin from sidebar' : 'Pin to sidebar'}
      </MenuItem>
      <MenuItem onClick={onPeople}>
        <UsersRound className="h-4 w-4 text-fg-2" />
        Open in People
      </MenuItem>
    </MenuContent>
  </MenuRoot>
);
