import React, { useMemo, useState } from 'react';
import { ArrowLeft, GitBranch, Kanban, Layers, List, Plus, Search } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import { cn } from '../../../lib/cn';
import { computeTimelineWindow } from '../../../lib/taskDates';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem } from '../../../types/achilles';
import { CreateWorkDialog } from '../registryWork/CreateWorkDialog';
import { useDemoWorkNotifier } from '../registryWork/demoWorkNotify';
import type { WorkSurface } from '../workSurface';
import { SprintBar, TaskBacklog } from '../TaskSprints';
import { moveManualRank, sortByManualOrder, useManualRankOrder } from '../registryWork/manualRankStore';
import type { OutlineReorder } from '../workOutline';
import { TaskBoard } from '../TaskBoard';
import { TaskTimeline } from '../TaskTimeline';
import { TaskListTable } from '../TaskListTable';
import { useWorkPrefs } from '../registryWork/useWorkPrefs';

type ProjectView = 'board' | 'backlog' | 'list' | 'timeline';

export interface ClassicProjectWorkProps extends WorkSurface {
  projectId: string;
  onBack: () => void;
}

/** The original real Board, sprint and backlog views behind Project → Work → Board, sprints & backlog. */
export const ClassicProjectWork: React.FC<ClassicProjectWorkProps> = ({ projectId, onBack, ...surface }) => {
  const { customTypes } = useWorkPrefs().state;
  const {
    currentUser,
    sprints,
    tasks,
    updateTask,
    startSprint,
    completeSprint,
    createSprint,
    getUserById,
    selectedTaskId,
    showToast,
  } = useAchilles();
  const notifier = useDemoWorkNotifier();
  const [view, setView] = useState<ProjectView>('board');
  const [query, setQuery] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [liveMessage, setLiveMessage] = useState('');
  const manualRankOrder = useManualRankOrder();
  const project = surface.projects.find((row) => row.id === projectId);
  const archived = project?.status === 'archived';
  const focus = surface.teams.focus;
  const projectItems = useMemo(() => {
    const focused = focus ? surface.items.filter((task) => surface.inContext(task, focus)) : surface.items;
    return focused.filter((task) => task.projectId === projectId && task.status !== 'triage' && task.status !== 'declined');
  }, [surface.items, surface.inContext, focus, projectId]);

  const filteredTasks = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projectItems;
    return projectItems.filter((task) =>
      [task.key ?? '', task.title, task.notes ?? '', ...(task.labels ?? [])].join(' ').toLowerCase().includes(q),
    );
  }, [projectItems, query]);

  const projectSprints = useMemo(
    () => sprints.filter((sprint) => sprint.projectId === projectId),
    [sprints, projectId],
  );
  const activeSprint = projectSprints.find((sprint) => sprint.status === 'active') ?? null;
  const plannedSprints = projectSprints.filter((sprint) => sprint.status === 'planned');
  const nextSprintName = `Sprint ${
    projectSprints.reduce(
      (max, sprint) => Math.max(max, Number(/(\d+)\s*$/.exec(sprint.name)?.[1] ?? 0)),
      projectSprints.length,
    ) + 1
  }`;
  const activeSprintIssues = activeSprint
    ? filteredTasks.filter((task) => task.sprintId === activeSprint.id && task.issueType !== 'epic')
    : [];

  const sprintPointsStats = useMemo(() => {
    if (!activeSprint) return { donePts: 0, totalPts: 0, pct: 0 };
    const allSprintIssues = tasks.filter(
      (task) =>
        task.sprintId === activeSprint.id &&
        task.issueType !== 'epic' &&
        task.status !== 'triage' &&
        task.status !== 'declined',
    );
    const totalPts = allSprintIssues.reduce((sum, task) => sum + (task.storyPoints ?? 0), 0);
    const donePts = allSprintIssues
      .filter((task) => task.status === 'done' || task.completed)
      .reduce((sum, task) => sum + (task.storyPoints ?? 0), 0);
    return { donePts, totalPts, pct: totalPts > 0 ? Math.round((donePts / totalPts) * 100) : 0 };
  }, [tasks, activeSprint]);

  const epicsById = useMemo(() => {
    const map = new Map<string, TaskItem>();
    for (const task of surface.items) {
      if (task.issueType === 'epic') map.set(task.id, task);
    }
    return map;
  }, [surface.items]);

  const timeline = useMemo(() => {
    const epics = projectItems.filter((task) => task.issueType === 'epic');
    const children = projectItems.filter((task) => task.issueType !== 'epic');
    const groups = epics.map((epic) => {
      const epicChildren = children.filter((child) => child.epicId === epic.id);
      const allProjectChildren = tasks.filter(
        (child) =>
          child.projectId === projectId && child.epicId === epic.id && child.issueType !== 'epic',
      );
      const doneCount = allProjectChildren.filter((child) => child.completed || child.status === 'done').length;
      const pct =
        allProjectChildren.length > 0
          ? Math.round((doneCount / allProjectChildren.length) * 100)
          : epic.completed
            ? 100
            : 0;
      return { epic, children: epicChildren, pct, totalCount: allProjectChildren.length };
    });
    const epicIds = new Set(epics.map((epic) => epic.id));
    const unlinked = children.filter((child) => !child.epicId || !epicIds.has(child.epicId));
    const ranges: Array<{ startDate?: string; endDate?: string }> = [];
    for (const sprint of projectSprints) ranges.push({ startDate: sprint.startDate, endDate: sprint.endDate });
    for (const group of groups) {
      ranges.push({ startDate: group.epic.startDate, endDate: group.epic.dueDate });
      for (const child of group.children) ranges.push({ startDate: child.startDate, endDate: child.dueDate });
    }
    for (const child of unlinked) ranges.push({ startDate: child.startDate, endDate: child.dueDate });
    return { groups, unlinked, window: computeTimelineWindow(ranges) };
  }, [projectItems, tasks, projectId, projectSprints]);

  if (!project) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-background px-6 text-center">
        <h1 className="text-lg font-semibold text-foreground">Project not available</h1>
        <p className="max-w-sm text-sm text-fg-2">This project may be private, archived, or removed from your access.</p>
        <Button type="button" variant="outline" size="sm" onClick={onBack}>
          Back to Work
        </Button>
      </div>
    );
  }

  const openItem = (id: string) => surface.open({ kind: 'item', id });
  const sprintOptions = [
    { value: '__backlog__', label: 'Backlog' },
    ...projectSprints
      .filter((sprint) => sprint.status !== 'completed')
      .map((sprint) => ({
        value: sprint.id,
        label: sprint.status === 'active' ? `${sprint.name} (Active)` : sprint.name,
      })),
  ];

  const moveToSprint = (task: TaskItem, value: string) => {
    if (archived) return;
    if (value === '__backlog__') {
      if (!updateTask(task.id, { sprintId: undefined, status: 'backlog' })) return;
      if (task.status !== 'backlog') notifier.notifyStatusChanged(task, 'backlog');
      showToast('Moved to Backlog', `${task.key ?? task.title} moved to Backlog.`, 'info');
      return;
    }
    const target = projectSprints.find((sprint) => sprint.id === value);
    const nextStatus = task.status === 'backlog' ? 'todo' : task.status;
    if (!updateTask(task.id, { sprintId: value, status: nextStatus })) return;
    if (nextStatus !== task.status) notifier.notifyStatusChanged(task, nextStatus);
    showToast('Sprint updated', `${task.key ?? task.title} moved to ${target?.name ?? 'Sprint'}.`, 'success');
  };

  const toggleItem = (id: string) => {
    if (archived) return;
    const target = filteredTasks.find((item) => item.id === id);
    if (!target) return;
    const nextStatus = target.completed ? 'todo' : 'done';
    if (updateTask(id, { status: nextStatus }) && nextStatus !== target.status) {
      notifier.notifyStatusChanged(target, nextStatus);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <header className="shrink-0 border-b border-border px-4 pt-4 md:px-6">
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onBack} className="h-8 max-md:h-11">
            <ArrowLeft className="h-3.5 w-3.5" />
            Overview
          </Button>
          <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: project.color }} aria-hidden="true" />
          <h1 className="min-w-0 flex-1 truncate text-lg font-semibold tracking-[-0.02em] text-foreground">
            {project.name}
          </h1>
          <Button
            type="button"
            size="sm"
            disabled={archived}
            onClick={() => setCreateOpen(true)}
            className="h-8 max-md:h-11"
          >
            <Plus className="h-4 w-4" />
            New work
          </Button>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2 pb-3">
          <SegmentedControl<ProjectView>
            size="sm"
            value={view}
            onValueChange={setView}
            ariaLabel="Project view"
            options={[
              { value: 'board', label: 'Board', icon: <Kanban className="h-3.5 w-3.5" /> },
              { value: 'backlog', label: 'Backlog', icon: <Layers className="h-3.5 w-3.5" /> },
              { value: 'list', label: 'List', icon: <List className="h-3.5 w-3.5" /> },
              { value: 'timeline', label: 'Timeline', icon: <GitBranch className="h-3.5 w-3.5" /> },
            ]}
          />
          <label className="relative min-w-[160px] flex-1 sm:max-w-xs">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search project work"
              aria-label="Search project work"
              className={cn(
                'h-8 w-full rounded-md border border-input bg-background pl-8 pr-3 text-sm text-foreground placeholder:text-fg-3',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11',
              )}
            />
          </label>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 pb-24 md:px-6">
        {archived && (
          <p role="note" className="mb-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            Archived project: this board, its sprints and backlog are read-only.
          </p>
        )}
        {view === 'board' && (
          <div className="flex min-h-0 flex-col gap-3">
            <SprintBar
              sprint={activeSprint}
              stats={sprintPointsStats}
              onComplete={(id) => !archived && completeSprint(id)}
              onOpenBacklog={() => setView('backlog')}
            />
            <TaskBoard
              tasks={activeSprintIssues}
              getUser={getUserById}
              epicsById={epicsById}
              selectedId={selectedTaskId}
              onOpen={openItem}
              onMove={(id, status) => {
                if (archived) return;
                const target = activeSprintIssues.find((item) => item.id === id);
                if (updateTask(id, { status }) && target && status !== target.status) {
                  notifier.notifyStatusChanged(target, status);
                }
              }}
            />
          </div>
        )}
        {view === 'backlog' && (
          <>
            <p role="status" aria-live="polite" className="sr-only">
              {liveMessage}
            </p>
            <TaskBacklog
              activeSprint={activeSprint}
              plannedSprints={plannedSprints}
              sprintItems={(sprint) =>
                sortByManualOrder(
                  filteredTasks.filter((task) => task.sprintId === sprint.id && task.issueType !== 'epic'),
                  manualRankOrder,
                )
              }
              backlogItems={sortByManualOrder(
                filteredTasks.filter(
                  (task) =>
                    task.issueType !== 'epic' &&
                    (!task.sprintId ||
                      !projectSprints.some((sprint) => sprint.id === task.sprintId && sprint.status !== 'completed')),
                ),
                manualRankOrder,
              )}
              projects={surface.projects}
              getUser={getUserById}
              selectedId={selectedTaskId}
              onOpen={openItem}
              onToggle={toggleItem}
              sprintOptions={sprintOptions}
              onMoveToSprint={moveToSprint}
              onStartSprint={(id) => !archived && startSprint(id)}
              onCompleteSprint={(id) => !archived && completeSprint(id)}
              onCreateSprint={(name, goal) => {
                if (!archived) createSprint(projectId, name || nextSprintName, goal);
              }}
              nextSprintName={nextSprintName}
              reorder={
                {
                  enabled: !archived && currentUser.orgRole !== 'guest' && query.trim() === '',
                  disabledReason: archived
                    ? 'Archived project is read-only.'
                    : currentUser.orgRole === 'guest'
                      ? 'You do not have permission to reorder work here.'
                      : query.trim() !== ''
                        ? 'Clear search to reorder work.'
                        : null,
                  onMove: (itemId, _label, anchor, announcement) => {
                    moveManualRank(
                      sortByManualOrder(filteredTasks, manualRankOrder).map((t) => t.id),
                      itemId,
                      anchor,
                    );
                    setLiveMessage(announcement);
                  },
                } satisfies OutlineReorder
              }
            />
          </>
        )}
        {view === 'list' && (
          <TaskListTable
            customTypes={customTypes}
            tasks={filteredTasks}
            projects={surface.projects}
            getUser={getUserById}
            selectedId={selectedTaskId}
            onOpen={openItem}
            onToggle={toggleItem}
            showProject={false}
            empty="No tasks match this view."
          />
        )}
        {view === 'timeline' && (
          <TaskTimeline
            groups={timeline.groups}
            unlinked={timeline.unlinked}
            window={timeline.window}
            selectedId={selectedTaskId}
            onOpen={openItem}
          />
        )}
      </div>

      <CreateWorkDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        surface={surface}
        defaults={{ projectId }}
        onCreated={() => showToast('Work created', `Added to ${project.name}.`, 'success')}
      />
    </div>
  );
};
