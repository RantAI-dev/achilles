import React, { useState } from 'react';
import NumberFlow from '@number-flow/react';
import { AlertCircle, CalendarClock, CheckCircle2, ChevronDown, Flag, Inbox, Lock, Pin, PinOff, Settings, Sun, UsersRound } from 'lucide-react';
import { SidebarSectionAddButton } from '../../components/layout/SidebarSectionAddButton';
import { Select } from '../../components/ui/select';
import { Tooltip } from '../../components/ui/tooltip';
import { cn } from '../../lib/cn';
import { canDeleteOrCreateTeam, canManageProject, canViewProject } from '../../lib/permissions';
import { getTaskDateBucket } from '../../lib/taskDates';
import { useAchilles } from '../../store/AchillesContext';
import { useWorkTeams } from './workTeams/useWorkTeams';
import { CreateWorkTeamDialog } from './workTeams/ui/CreateWorkTeamDialog';
import { openPeopleTeamsDirectory } from './workTeams/ui/WorkTeamBits';

const itemClass = (active: boolean) =>
  cn(
    'flex h-8 w-full items-center gap-2 rounded-lg px-2 text-[13.5px] font-medium cursor-pointer',
    'transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98]',
    active ? 'bg-brand-soft text-brand-text' : 'text-fg-2 hover:bg-sidebar-accent hover:text-foreground'
  );

/** A count that only takes colour when it needs attention (overdue, waiting in triage). */
const Count: React.FC<{ n: number; tone?: string }> = ({ n, tone }) => (
  <span className={cn('ml-auto shrink-0 text-xs tabular-nums', n > 0 && tone ? `${tone} font-semibold text-[var(--ce-text)]` : 'text-fg-3')}>
    <NumberFlow value={n} />
  </span>
);

const Heading: React.FC<{ children: React.ReactNode; aside?: React.ReactNode }> = ({ children, aside }) => (
  <div className="mb-1 flex h-7 items-center justify-between gap-2 px-2 pt-1">
    <p className="text-xs font-medium text-fg-3">{children}</p>
    {aside && <span className="flex items-center gap-0.5">{aside}</span>}
  </div>
);

/** The Tasks menu: my task buckets with icons, the issue queues, then projects with an optional team filter. */
export const TasksSidebarSection: React.FC = () => {
  const {
    currentUser,
    teams,
    tasks,
    projects,
    taskScope,
    setTaskScope,
    activeProjectId,
    setActiveProjectId,
    activeProjectScope,
    openCreateProjectDialog,
    openEditProjectDialog,
    setSelectedTaskId,
    tasksFilter,
    setTasksFilter,
    setActiveModule,
    setContactsTab,
  } = useAchilles();
  const workTeams = useWorkTeams();
  const [teamFilter, setTeamFilter] = useState('all');
  const [newTeamOpen, setNewTeamOpen] = useState(false);

  const allViewable = projects.filter((p) => p.status !== 'archived' && canViewProject(currentUser, p, teams));
  const viewableIds = new Set(allViewable.map((p) => p.id));
  const scoped = (activeProjectScope ? tasks.filter((t) => t.projectId === activeProjectScope) : tasks).filter(
    (t) => !t.projectId || viewableIds.has(t.projectId)
  );
  const triageCount = scoped.filter((t) => t.status === 'triage').length;
  const reportedCount = scoped.filter((t) => t.reporterId === currentUser.id).length;
  const mine = scoped.filter(
    (t) => t.assigneeId === currentUser.id && t.issueType !== 'epic' && t.status !== 'triage' && t.status !== 'declined'
  );
  const inBucket = (b: 'today' | 'upcoming' | 'overdue') =>
    mine.filter((t) => !t.completed && getTaskDateBucket(t.dueDate, t.completed, t.status) === b).length;
  const views = [
    { id: 'today', label: 'Today', Icon: Sun, count: inBucket('today') },
    { id: 'upcoming', label: 'Upcoming', Icon: CalendarClock, count: inBucket('upcoming') },
    { id: 'overdue', label: 'Overdue', Icon: AlertCircle, count: inBucket('overdue'), tone: 'cal-tone-red' },
    { id: 'completed', label: 'Completed', Icon: CheckCircle2, count: mine.filter((t) => t.completed).length },
  ] as const;
  const shownProjects = allViewable.filter((p) => teamFilter === 'all' || p.ownerTeamId === teamFilter);
  const go = (fn: () => void) => () => {
    fn();
    if (workTeams.enabled && workTeams.page !== null) workTeams.navigate(null);
    setSelectedTaskId(null);
  };
  const openProjectRoster = (projectId: string) => {
    if (!workTeams.enabled) return;
    const key = `project:${projectId}` as const;
    workTeams.setFocus(key);
    workTeams.navigate({ kind: 'roster', context: key });
    setSelectedTaskId(null);
  };
  const openPeopleDirectory = () => openPeopleTeamsDirectory(setActiveModule, setContactsTab);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* The breadcrumb shows the module name; this heading names the menu for screen readers. */}
      <h2 className="sr-only">Tasks</h2>
      <div className="flex-1 overflow-y-auto px-2 pt-1 pb-2 scroll-fade-y">
        <Heading>My tasks</Heading>
        <div className="mb-5 space-y-0.5">
          {views.map((v) => {
            const active = taskScope === 'my' && tasksFilter === v.id;
            return (
              <button
                key={v.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={go(() => {
                  setTaskScope('my');
                  setTasksFilter(v.id);
                })}
                className={itemClass(active)}
              >
                <v.Icon className="h-4 w-4 shrink-0 opacity-80" />
                <span className="truncate">{v.label}</span>
                <Count n={v.count} tone={'tone' in v ? v.tone : undefined} />
              </button>
            );
          })}
        </div>

        <Heading>Issues</Heading>
        <div className="mb-5 space-y-0.5">
          <button type="button" aria-current={taskScope === 'triage' ? 'page' : undefined} onClick={go(() => setTaskScope('triage'))} className={itemClass(taskScope === 'triage')}>
            <Inbox className="h-4 w-4 shrink-0 opacity-80" />
            <span className="truncate">Triage</span>
            <Count n={triageCount} tone="cal-tone-red" />
          </button>
          <button type="button" aria-current={taskScope === 'reported' ? 'page' : undefined} onClick={go(() => setTaskScope('reported'))} className={itemClass(taskScope === 'reported')}>
            <Flag className="h-4 w-4 shrink-0 opacity-80" />
            <span className="truncate">Reported by me</span>
            <Count n={reportedCount} />
          </button>
        </div>

        <Heading
          aside={
            <>
              {currentUser.orgRole !== 'guest' && teams.length > 1 && (
                <Select
                  variant="property"
                  value={teamFilter}
                  onValueChange={setTeamFilter}
                  options={[{ value: 'all', label: 'All teams' }, ...teams.map((t) => ({ value: t.id, label: t.name }))]}
                  renderValue={(o) => (
                    <span className="flex items-center gap-1">
                      <span className="truncate">{o?.label ?? 'All teams'}</span>
                      <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
                    </span>
                  )}
                  aria-label="Show projects of team"
                  className={cn(
                    'mx-0 h-6 max-w-[132px] gap-1 px-1.5 text-xs',
                    teamFilter === 'all' ? 'text-fg-3 hover:text-foreground' : 'bg-brand-soft text-foreground hover:bg-brand-soft-2'
                  )}
                />
              )}
              {currentUser.orgRole !== 'guest' && <SidebarSectionAddButton tooltip="New project" onClick={() => openCreateProjectDialog()} />}
            </>
          }
        >
          Projects
        </Heading>

        <div className="space-y-0.5">
          {shownProjects.length === 0 && <p className="px-2 py-1.5 text-[13px] text-fg-3">No projects for this team.</p>}
          {shownProjects.map((proj) => {
            const active = taskScope === 'project' && activeProjectId === proj.id;
            const canManage = canManageProject(currentUser, proj, teams);
            const ownerTeam = proj.ownerTeamId ? teams.find((t) => t.id === proj.ownerTeamId) : undefined;
            const openCount = tasks.filter(
              (t) => !t.completed && t.issueType !== 'epic' && t.status !== 'triage' && t.status !== 'declined' && t.projectId === proj.id
            ).length;
            const projectHasActions = workTeams.enabled || canManage;
            return (
              <div key={proj.id} className="group relative">
                <Tooltip
                  content={`${proj.key} · ${
                    ownerTeam ? `Owned by ${ownerTeam.name}` : proj.visibility === 'private' ? 'Private project' : 'Cross-functional project'
                  }`}
                  side="right"
                >
                  <button
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={go(() => {
                      setTaskScope('project');
                      setActiveProjectId(proj.id);
                    })}
                    className={itemClass(active)}
                  >
                    <span className="h-2 w-2 shrink-0 rounded-[3px]" style={{ backgroundColor: proj.color }} />
                    <span className="truncate">{proj.name}</span>
                    {proj.visibility === 'private' && <Lock className="h-3 w-3 shrink-0 opacity-60" />}
                    <span
                      className={cn(
                        'ml-auto shrink-0 text-xs tabular-nums text-fg-3 transition-opacity duration-150',
                        // Touch has no hover, so the actions stay shown: the count steps left of them instead of under them.
                        projectHasActions && (workTeams.enabled && canManage ? '[@media(hover:none)]:mr-14' : '[@media(hover:none)]:mr-7'),
                        projectHasActions && 'group-hover:opacity-0 group-focus-within:opacity-0'
                      )}
                    >
                      {openCount}
                    </span>
                  </button>
                </Tooltip>
                {projectHasActions && (
                  <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                    {workTeams.enabled && (
                      <Tooltip content="Teams" side="right">
                        <button
                          type="button"
                          onClick={() => openProjectRoster(proj.id)}
                          aria-label={`Teams for ${proj.name}`}
                          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-fg-3 transition-[color,background-color] duration-150 hover:bg-background/80 hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                        >
                          <UsersRound className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </Tooltip>
                    )}
                    {canManage && (
                      <Tooltip content="Edit project" side="right">
                        <button
                          type="button"
                          onClick={() => openEditProjectDialog(proj.id)}
                          aria-label={`Edit ${proj.name}`}
                          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-fg-3 transition-[color,background-color] duration-150 hover:bg-background/80 hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                        >
                          <Settings className="h-3.5 w-3.5" />
                        </button>
                      </Tooltip>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {workTeams.enabled && (
          <>
            <Heading
              aside={
                canDeleteOrCreateTeam(currentUser) ? (
                  <SidebarSectionAddButton tooltip="New team" onClick={() => setNewTeamOpen(true)} />
                ) : undefined
              }
            >
              My teams
            </Heading>
            <div className="space-y-0.5 pb-2">
              {workTeams.myTeams.length === 0 && <p className="px-2 py-1.5 text-[13px] text-fg-3">No teams yet.</p>}
              {workTeams.myTeams.map((team) => {
                const active = workTeams.page?.kind === 'team' && workTeams.page.teamId === team.id;
                const pinned = workTeams.pinnedIds.includes(team.id);
                return (
                  <div key={team.id} className="group relative flex items-center">
                    <button
                      type="button"
                      aria-current={active ? 'page' : undefined}
                      onClick={() => {
                        workTeams.navigate({ kind: 'team', teamId: team.id, tab: 'work' });
                        setSelectedTaskId(null);
                      }}
                      className={cn(itemClass(active), 'min-w-0 flex-1 pr-7')}
                    >
                      <UsersRound className="h-4 w-4 shrink-0 opacity-80" aria-hidden="true" />
                      <span className="truncate">{team.name}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => workTeams.togglePin(team.id)}
                      aria-label={pinned ? `Unpin ${team.name}` : `Pin ${team.name}`}
                      aria-pressed={pinned}
                      title={pinned ? 'Unpin team' : 'Pin team'}
                      className={cn(
                        'absolute right-0.5 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded-md transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                        pinned
                          ? 'text-brand-text hover:bg-sidebar-accent'
                          : 'text-fg-3 opacity-0 hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100'
                      )}
                    >
                      {pinned ? <Pin className="h-3 w-3" aria-hidden="true" /> : <PinOff className="h-3 w-3" aria-hidden="true" />}
                    </button>
                  </div>
                );
              })}
              <button type="button" onClick={openPeopleDirectory} className={itemClass(false)}>
                <UsersRound className="h-4 w-4 shrink-0 opacity-80" aria-hidden="true" />
                <span className="truncate">Browse all teams</span>
              </button>
            </div>
            <CreateWorkTeamDialog open={newTeamOpen} onOpenChange={setNewTeamOpen} workTeams={workTeams} />
          </>
        )}
      </div>
    </div>
  );
};
