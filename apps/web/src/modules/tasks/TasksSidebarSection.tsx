import { ServerSidebar } from './serverWork/ServerSidebar';
import { TeamIcon } from './workTeams/TeamIcon';
import { openPeopleTeamsDirectory } from './workTeams/ui/WorkTeamBits';
import React, { useMemo } from 'react';
import NumberFlow from '@number-flow/react';
import {
  AlertCircle,
  ArrowUpRight,
  Box,
  CalendarClock,
  CheckCircle2,
  FolderKanban,
  Inbox,
  Layers,
  LayoutDashboard,
  List,
  Pin,
  Sun,
} from 'lucide-react';
import { Select } from '../../components/ui/select';
import { useAccess } from '../../api/AccessProvider';
import { cn } from '../../lib/cn';
import { getTaskDateBucket } from '../../lib/taskDates';
import { useAchilles } from '../../store/AchillesContext';
import type { TasksFilter } from '../../store/types';
import { isTaskArchived } from './registryWork/workRules';
import { useWorkNavigation } from './workShell/workNavStore';
import { useWorkSurface } from './workShell/useWorkSurface';

const itemClass = (active: boolean) =>
  cn(
    'flex h-8 w-full items-center gap-2 rounded-lg px-2 text-[13.5px] font-medium cursor-pointer',
    'transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98]',
    active ? 'bg-brand-soft text-brand-text' : 'text-fg-2 hover:bg-sidebar-accent hover:text-foreground',
  );

const Count: React.FC<{ n: number; tone?: string }> = ({ n, tone }) => (
  <span className={cn('ml-auto shrink-0 text-xs tabular-nums', n > 0 && tone ? `${tone} font-semibold text-[var(--ce-text)]` : 'text-fg-3')}>
    <NumberFlow value={n} />
  </span>
);

const Heading: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className="mb-1 flex h-7 items-center px-2 pt-1 text-xs font-medium text-fg-3">{children}</p>
);

/** Work's single, quiet menu: My work, All Work / Portfolio, the active focus, and My teams. */
export const TasksSidebarSection: React.FC = () => {
  return useAccess().route('tasks') === 'api' ? <ServerSidebar /> : <LocalSidebar />;
};

const LocalSidebar: React.FC = () => {
  const app = useAchilles();
  const [teamFilter, setTeamFilter] = React.useState('all');
  const access = useAccess();
  const { canAccess } = access;
  const nav = useWorkNavigation();
  const surface = useWorkSurface(nav.open);
  const { currentUser } = app;
  const workEnabled = access.canAccess('tasks') && access.route('tasks') === 'demo';

  const view = nav.state.view;
  const focused = useMemo(
    () => (surface.teams.focus ? surface.items.filter((task) => surface.inContext(task, surface.teams.focus!)) : surface.items),
    [surface.items, surface.inContext, surface.teams.focus],
  );
  const activeVisible = useMemo(
    () => focused.filter((task) => !isTaskArchived(task, surface.projects)),
    [focused, surface.projects],
  );
  const mine = useMemo(
    () =>
      activeVisible.filter(
        (task) =>
          task.assigneeId === currentUser.id &&
          task.issueType !== 'epic' &&
          task.status !== 'triage' &&
          task.status !== 'declined',
      ),
    [activeVisible, currentUser.id],
  );
  const isDone = (task: (typeof mine)[number]) => task.completed || task.status === 'done';
  const bucketCount = (bucket: TasksFilter) => {
    if (bucket === 'all') return mine.length;
    if (bucket === 'completed') return mine.filter(isDone).length;
    return mine.filter(
      (task) => !isDone(task) && getTaskDateBucket(task.dueDate, task.completed, task.status) === bucket,
    ).length;
  };

  const buckets: ReadonlyArray<{ id: TasksFilter; label: string; Icon: React.FC<{ className?: string }> ; tone?: string }> = [
    { id: 'all', label: 'All', Icon: List },
    { id: 'today', label: 'Today', Icon: Sun },
    { id: 'upcoming', label: 'Upcoming', Icon: CalendarClock },
    { id: 'overdue', label: 'Overdue', Icon: AlertCircle, tone: 'cal-tone-red' },
    { id: 'completed', label: 'Completed', Icon: CheckCircle2 },
  ];

  const focus = surface.teams.focus;
  const focusContext = focus ? surface.teams.contexts.find((context) => context.key === focus) : undefined;
  const focusIsProduct = !!focus?.startsWith('product:');
  const viewProjectId = view.kind === 'project' ? view.id : null;
  const viewProductId = view.kind === 'product' ? view.id : null;
  const focusOpenActive = focus
    ? focusIsProduct
      ? viewProductId === focus.slice('product:'.length)
      : viewProjectId === focus.slice('project:'.length)
    : false;

  const openFocus = () => {
    if (!focus) return;
    const id = focus.slice(focus.indexOf(':') + 1);
    nav.open({ kind: focusIsProduct ? 'product' : 'project', id, tab: focusIsProduct ? 'catalog' : 'overview' });
    app.setSelectedTaskId(null);
  };

  const openTeam = (teamId: string) => {
    const page = { kind: 'team' as const, teamId, tab: 'work' as const };
    surface.teams.navigate(page);
    nav.navigateView({ kind: 'teams' }, { teamPage: page });
    app.setSelectedTaskId(null);
  };

  const openAllWork = () => {
    nav.navigateView({ kind: 'all' });
    app.setSelectedTaskId(null);
  };

  const openPortfolio = () => {
    nav.navigateView({ kind: 'portfolio' });
    app.setSelectedTaskId(null);
  };

  const browseTeams = () => {
    openPeopleTeamsDirectory(app.setActiveModule, app.setContactsTab);
  };

  const visibleProjects = useMemo(
    () => surface.projects.filter((project) => project.status !== 'archived'),
    [surface.projects],
  );

  // The sidebar shortcut is the only entity link; it follows the active focus, never a copied list.
  const globalWorkTabs = [
    { key: 'all', label: 'All Work', Icon: Layers, count: activeVisible.length, active: view.kind === 'all', onClick: openAllWork },
    { key: 'portfolio', label: 'Portfolio', Icon: LayoutDashboard, count: undefined, active: view.kind === 'portfolio', onClick: openPortfolio },
  ];

  if (!workEnabled) {
    return (
      <div className="flex h-full flex-col overflow-hidden px-3 py-4">
        <h2 className="sr-only">Work</h2>
        <p className="text-xs text-fg-3">Work isn’t available in this workspace.</p>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <h2 className="sr-only">Work</h2>
      <nav aria-label="Work" className="flex-1 overflow-y-auto px-2 pt-1 pb-2 scroll-fade-y">
        <Heading>My work</Heading>
        <div className="mb-5 space-y-0.5">
          {buckets.map(({ id, label, Icon, tone }) => {
            const active = view.kind === 'my' && view.bucket === id;
            return (
              <button
                key={id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => {
                  nav.navigateView({ kind: 'my', bucket: id });
                  app.setSelectedTaskId(null);
                }}
                className={itemClass(active)}
              >
                <Icon className="h-4 w-4 shrink-0 opacity-80" />
                <span className="truncate">{label}</span>
                <Count n={bucketCount(id)} tone={tone} />
              </button>
            );
          })}
        </div>

        <Heading>Workspace</Heading>
        <div className="mb-5 space-y-0.5">
          {globalWorkTabs.map(({ key, label, Icon, count, active, onClick }) => (
            <button
              key={key}
              type="button"
              aria-current={active ? 'page' : undefined}
              onClick={onClick}
              className={itemClass(active)}
            >
              <Icon className="h-4 w-4 shrink-0 opacity-80" />
              <span className="truncate">{label}</span>
              {count !== undefined && <Count n={count} />}
            </button>
          ))}
          {focus && (
            <button
              type="button"
              aria-current={focusOpenActive ? 'page' : undefined}
              onClick={openFocus}
              className={itemClass(focusOpenActive)}
            >
              {focusIsProduct ? (
                <Box className="h-4 w-4 shrink-0 opacity-80" />
              ) : (
                <FolderKanban className="h-4 w-4 shrink-0 opacity-80" />
              )}
              <span className="truncate">{focusIsProduct ? 'Product catalog' : 'Project overview'}</span>
              <ArrowUpRight className="ml-auto h-3.5 w-3.5 shrink-0 opacity-70" />
            </button>
          )}
        </div>

        {(surface.teams.myTeams.length > 0 || canAccess('contacts')) && (
          <section aria-label="My teams">
            <div className="flex items-center justify-between">
              <Heading>My teams</Heading>
              <Select variant="property" aria-label="Filter my teams" value={teamFilter}
                onValueChange={setTeamFilter} className="h-6 text-xs text-fg-3"
                options={[{ value: 'all', label: 'All' }, { value: 'pinned', label: 'Pinned' }]} />
            </div>
            {teamFilter === 'pinned' && !surface.teams.myTeams.some(t => surface.teams.pinnedIds.includes(t.id)) && (
              <p className="px-2 py-1 text-xs text-fg-3">No pinned teams</p>
            )}
            <div className="mb-5 space-y-0.5">
              {surface.teams.myTeams.filter(t => teamFilter === 'all' || surface.teams.pinnedIds.includes(t.id)).map((team) => {
                const active = surface.teams.page?.kind === 'team' && surface.teams.page.teamId === team.id;
                const pinned = surface.teams.pinnedIds.includes(team.id);
                return (
                  <div key={team.id} className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => openTeam(team.id)}
                    className={itemClass(active)}
                  >
                    <TeamIcon name={team.name} id={team.id} />
                    <span className="truncate">{team.name}</span>
                  </button>
                  <button type="button" onClick={() => surface.teams.togglePin(team.id)}
                    aria-label={`${pinned ? 'Unpin' : 'Pin'} ${team.name}`} aria-pressed={pinned}
                    className="rounded p-2 text-fg-3 hover:bg-muted aria-pressed:text-primary">
                    <Pin className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  </div>
                );
              })}
              {canAccess('contacts') && (
                <button type="button" onClick={browseTeams} className={itemClass(false)}>
                  <Inbox className="h-4 w-4 shrink-0 opacity-80" />
                  <span className="truncate">Browse all teams</span>
                </button>
              )}
            </div>
          </section>
        )}
        {focusContext?.archived && (
          <p className="px-2 text-[11px] text-fg-3">This focused context is archived. Work is read-only there.</p>
        )}
        {visibleProjects.length === 0 && surface.teams.myTeams.length === 0 && (
          <p className="px-2 text-[12px] text-fg-3">No visible projects yet.</p>
        )}
      </nav>
    </div>
  );
};
