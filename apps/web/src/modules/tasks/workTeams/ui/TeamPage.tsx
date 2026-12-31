import { TeamIntake } from '../../../approvals/TeamIntake';
import { useAccess } from '../../../../api/AccessProvider';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Layers, MoreHorizontal, PanelRight, Pin, Plus, UsersRound } from 'lucide-react';
import { useAchilles } from '../../../../store/AchillesContext';
import { canManageTeam } from '../../../../lib/permissions';
import { useIsPhone } from '../../../../lib/phone';
import { Button } from '../../../../components/ui/button';
import { MenuContent, MenuItem, MenuRoot, MenuSeparator, MenuTrigger } from '../../../../components/ui/menu';
import { Tooltip } from '../../../../components/ui/tooltip';
import { ManageTeamDialog } from '../../../../components/overlays/ManageTeamDialog';
import { teamMemberIds } from '../../../contacts/teamMembers';
import { ExpandingSearch } from '../../../../components/ui/ExpandingSearch';
import { PhoneTaskGroupMenu, type PhoneTaskGrouping } from '../../PhoneTaskList';
import { PeekModeGroup, ViewRow } from '../../workShell/MyWorkHeader';
import { PhoneViewChips, phoneViews } from '../../workShell/PhoneViewChips';
import { useTeamWorkViews } from '../../workShell/myWorkViews';
import type { ContextKey, WorkTeams } from '../contract';
import { LinkTeamDialog } from './LinkTeamDialog';
import { TeamWork } from './TeamWork';
import { AvatarStack, contextName, openPeopleTeamsDirectory } from './WorkTeamBits';
import { TeamDetailsPanel } from './TeamDetailsPanel';
import { TeamTile } from '../TeamIcon';
import { isOpen } from '../../connectedWork/itemRules';

interface TeamPageProps {
  workTeams: WorkTeams;
  onCreateWork: (defaults: { teamId?: string; projectId?: string; context?: ContextKey }) => void;
  onOpenWork?: (id: string) => void;
}

type TeamTab = 'work' | 'intake';


const TEAM_GROUPS: PhoneTaskGrouping[] = ['status', 'assignee', 'due', 'project'];

const linkClass =
  'inline-flex h-7 items-center rounded-md px-1.5 text-xs font-medium text-primary transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40';

export const TeamPage: React.FC<TeamPageProps> = ({ workTeams, onCreateWork, onOpenWork }) => {
  const {
    currentUser,
    users,
    teams: directoryTeams,
    projects,
    selectedTaskId,
    setSelectedTaskId,
    setActiveModule,
    setContactsTab,
  } = useAchilles();
  const isPhone = useIsPhone();
  const intakeEnabled = useAccess().canAccess('approvals');
  const rawPage = workTeams.page;
  const page = rawPage?.kind === 'team' ? rawPage : null;
  const team = page ? directoryTeams.find((t) => t.id === page.teamId) : undefined;
  const [manageOpen, setManageOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  // Members and projects moved from tabs into the details panel; old links to those tabs open it.
  const linkedToDetails = page?.tab === 'members' || page?.tab === 'contexts';
  const [detailsOpen, setDetailsOpen] = useState(linkedToDetails);
  const detailsButton = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState('');
  const views = useTeamWorkViews(currentUser.id, page?.teamId ?? '');
  // A phone has no timeline, so a timeline view opens there as the first view a phone can show.
  const view = isPhone && views.current.type === 'timeline' ? phoneViews(views.views)[0] ?? views.current : views.current;

  useEffect(() => {
    setManageOpen(false);
    setLinkOpen(false);
  }, [team?.id]);

  useEffect(() => {
    if (linkedToDetails) setDetailsOpen(true);
  }, [linkedToDetails, team?.id]);

  // The Calendar tab became a view: an old link to it opens the team's first calendar view.
  const linkedCalendar = page?.tab === 'calendar' ? views.views.find((v) => v.type === 'calendar')?.id : undefined;
  useEffect(() => {
    if (linkedCalendar) views.select(linkedCalendar);
  }, [linkedCalendar, team?.id]);

  // One side panel at a time: opening work closes the team's details.
  useEffect(() => {
    if (selectedTaskId) setDetailsOpen(false);
  }, [selectedTaskId]);

  const rawTab = page?.tab === 'intake' && !intakeEnabled ? 'work' : page?.tab ?? 'work';
  const tab: TeamTab = rawTab === 'members' || rawTab === 'contexts' || rawTab === 'calendar' ? 'work' : rawTab;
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
  // A view's saved project counts only while it exists and is open; otherwise the view shows everything.
  const viewProject = projects.find((p) => p.id === view.projectId && p.status !== 'archived');
  const projectDefault = viewProject?.id ?? (focusContext?.key.startsWith('project:') ? focusContext.key.slice(8) : undefined);
  const teamProjects = projects.filter((p) => p.id === viewProject?.id || work.some((task) => task.projectId === p.id));
  const q = query.trim().toLowerCase();
  const shown = work.filter((task) => {
    // Epics span weeks, so a calendar day would misplace them.
    if (view.type === 'calendar' && task.issueType === 'epic') return false;
    if (viewProject && task.projectId !== viewProject.id) return false;
    return !q || [task.key ?? '', task.title, task.notes ?? '', ...(task.labels ?? [])].join(' ').toLowerCase().includes(q);
  });
  const openWork = onOpenWork ?? setSelectedTaskId;
  const scope = focusContext ? ` in ${contextName(workTeams.contexts, workTeams.focus)}` : '';
  const empty = q
    ? 'No work matches this search.'
    : page.openOnly
      ? `No open work for ${team.name}${scope}.`
      : focusContext
        ? `No work for ${team.name}${scope}.`
        : `No work in ${team.name} yet.`;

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
  const newWork = (
    <Button size="sm" className="h-8" onClick={() => onCreateWork({ teamId: team.id, projectId: projectDefault, context: workTeams.focus ?? undefined })}>
      <Plus className="h-4 w-4" aria-hidden="true" />
      <span className="max-sm:sr-only">New work</span>
    </Button>
  );

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
      {tab !== 'intake' && (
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
              className="inline-flex h-8 items-center rounded-full px-1.5 max-sm:hidden transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <AvatarStack ids={memberIds} users={users} />
            </button>
          </div>
          {!isPhone && <ExpandingSearch value={query} onChange={setQuery} label={`Search ${team.name}`} />}
          <TeamMoreMenu
            pinned={pinned}
            detailsOpen={detailsOpen}
            onDetails={toggleDetails}
            onPin={() => workTeams.togglePin(team.id)}
            onPeople={openPeople}
          />
          {isPhone && (view.type === 'table' || view.type === 'list') && (
            <PhoneTaskGroupMenu value={view.group} groups={TEAM_GROUPS} onChange={(group) => views.update(view.id, { group })} />
          )}
          {newWork}
        </div>
        {isPhone ? (
          <PhoneViewChips views={phoneViews(views.views)} current={view} onSelect={views.select} project={viewProject} />
        ) : (
          <ViewRow
            views={views.views}
            current={view}
            onSelect={views.select}
            onAdd={views.add}
            onRename={(id, name) => views.update(id, { name })}
            onDuplicate={views.duplicate}
            onDelete={(id) => {
              const name = views.views.find((v) => v.id === id)?.name ?? 'View';
              const undo = views.remove(id);
              toast(`Deleted ${name}`, { action: { label: 'Undo', onClick: undo } });
            }}
            onChangeView={(patch) => views.update(view.id, patch)}
            projects={teamProjects}
            groupings={TEAM_GROUPS}
          />
        )}
      </div>
      )}

      {tab === 'intake' ? (
        <TeamIntake key={team.id} teamId={team.id} actions={newWork} />
      ) : (
        <div className={`flex min-h-0 flex-1 flex-col overflow-y-auto ${isPhone ? 'px-4 py-4 pb-24' : 'px-6 pb-6'}`}>
          {(focusContext || page.openOnly) && (
            <div className="flex shrink-0 flex-wrap items-center gap-2 pt-3 text-xs text-fg-2">
              {focusContext && (
                <>
                  <Layers className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
                  <span>
                    Work in <span className="font-medium text-foreground">{contextName(workTeams.contexts, workTeams.focus)}</span> by focus.
                  </span>
                  <button type="button" onClick={() => workTeams.setFocus(null)} className={linkClass}>
                    Clear focus
                  </button>
                </>
              )}
              {page.openOnly && (
                <>
                  {focusContext && <span className="text-fg-3" aria-hidden="true">·</span>}
                  <span>Open work only</span>
                  <button type="button" onClick={() => workTeams.navigate({ kind: 'team', teamId: team.id, tab: 'work' })} className={linkClass}>
                    Show all work
                  </button>
                </>
              )}
            </div>
          )}
          <TeamWork teamName={team.name} tasks={shown} view={view} projects={projects} people={members} isPhone={isPhone} onOpen={openWork} empty={empty} />
        </div>
      )}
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
}> = ({ pinned, detailsOpen, onDetails, onPin, onPeople }) => {
  const [open, setOpen] = useState(false);
  return (
  <MenuRoot open={open} onOpenChange={setOpen}>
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
      <MenuSeparator />
      <PeekModeGroup onPicked={() => setOpen(false)} />
    </MenuContent>
  </MenuRoot>
  );
};
