import React, { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { CheckCircle2, Plus, Search } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import type { DataGroup } from '../../../components/ui/data-table';
import { cn } from '../../../lib/cn';
import { computeTimelineWindow, getTaskDateBucket } from '../../../lib/taskDates';
import { useAchilles } from '../../../store/AchillesContext';
import type { TasksFilter } from '../../../store/types';
import type { TaskItem } from '../../../types/achilles';
import { canCreateInProjects, isDone } from '../connectedWork/itemRules';
import { CreateWorkDialog } from '../registryWork/CreateWorkDialog';
import { useDemoWorkNotifier } from '../registryWork/demoWorkNotify';
import { isTaskArchived } from '../registryWork/workRules';
import type { WorkSurface } from '../workSurface';
import { groupTasks, PhoneTaskGroupMenu, PhoneTaskList } from '../PhoneTaskList';
import { phoneGrouping, PhoneViewChips, phoneViews } from './PhoneViewChips';
import { TaskBoard } from '../TaskBoard';
import { TaskListTable } from '../TaskListTable';
import { TaskTimeline } from '../TaskTimeline';
import { WorkMonthCalendar } from '../WorkMonthCalendar';
import { useWorkPrefs } from '../registryWork/useWorkPrefs';
import { MyWorkHeader } from './MyWorkHeader';
import { useMyWorkViews } from './myWorkViews';

export const BUCKET_LABEL: Record<TasksFilter, string> = {
  all: 'My work',
  today: 'Today',
  upcoming: 'Upcoming',
  overdue: 'Overdue',
  completed: 'Completed',
};

export interface MyWorkProps extends WorkSurface {
  bucket: TasksFilter;
  isPhone: boolean;
}

/** My work: the viewer's assigned, accepted items, intersected with the global focus after ACL. */
export const MyWork: React.FC<MyWorkProps> = ({ bucket, isPhone, ...surface }) => {
  const { customTypes } = useWorkPrefs().state;
  const { currentUser, updateTask, addTask, getUserById, showToast, selectedTaskId } = useAchilles();
  const notifier = useDemoWorkNotifier();
  const [query, setQuery] = useState('');
  const views = useMyWorkViews(currentUser.id);
  const forPhone = phoneViews(views.views);
  // A phone has no timeline, so a timeline view opens there as the first view a phone can show.
  const view = isPhone && views.current.type === 'timeline' ? forPhone[0] ?? views.current : views.current;
  const [quickTitle, setQuickTitle] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const focus = surface.teams.focus;
  // A saved project that was deleted, archived or hidden from the viewer stops filtering.
  const viewProjectId =
    view.projectId && surface.projects.some((p) => p.id === view.projectId && p.status !== 'archived') ? view.projectId : null;
  const shownView = viewProjectId === view.projectId ? view : { ...view, projectId: viewProjectId };

  const mine = useMemo(() => {
    const focused = focus ? surface.items.filter((task) => surface.inContext(task, focus)) : surface.items;
    return focused.filter((task) => {
      if (task.assigneeId !== currentUser.id) return false;
      if (task.issueType === 'epic') return false;
      if (task.status === 'triage' || task.status === 'declined') return false;
      if (isTaskArchived(task, surface.projects)) return false;
      return true;
    });
  }, [surface.items, surface.projects, surface.inContext, focus, currentUser.id]);

  const tasks = useMemo(() => {
    const q = query.trim().toLowerCase();
    const inView = viewProjectId ? mine.filter((task) => task.projectId === viewProjectId) : mine;
    return inView.filter((task) => {
      if (q) {
        const haystack = [task.key ?? '', task.title, task.notes ?? '', ...(task.labels ?? [])].join(' ').toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      if (bucket === 'all') return true;
      if (bucket === 'completed') return isDone(task);
      if (isDone(task)) return false;
      return getTaskDateBucket(task.dueDate, task.completed, task.status) === bucket;
    });
  }, [mine, query, bucket, viewProjectId]);

  const openCount = bucket === 'completed' ? tasks.length : tasks.filter((task) => !isDone(task)).length;

  // Sections of the table; work already done folds into Completed at the end.
  const groups = useMemo<DataGroup<TaskItem>[]>(() => {
    const split = bucket !== 'completed';
    const open = split ? tasks.filter((task) => !isDone(task)) : tasks;
    const sections: DataGroup<TaskItem>[] = groupTasks(open, view.group, surface.projects).map((g) => ({ key: g.id, label: g.label, rows: g.tasks }));
    const done = split ? tasks.filter(isDone) : [];
    if (done.length > 0) sections.push({ key: '__done__', label: 'Completed', rows: done, folded: true });
    return sections;
  }, [tasks, bucket, view.group, surface.projects]);

  const timeline = useMemo(() => {
    if (view.type !== 'timeline') return null;
    const dated = tasks.filter((task) => task.startDate || task.dueDate);
    return {
      window: computeTimelineWindow(dated.map((task) => ({ startDate: task.startDate, endDate: task.dueDate }))),
      sections: groupTasks(dated, 'project', surface.projects).map((g) => ({ key: g.id, label: g.label, tasks: g.tasks })),
    };
  }, [view.type, tasks, surface.projects]);

  const epicsById = useMemo(() => {
    const map = new Map<string, TaskItem>();
    for (const task of surface.items) {
      if (task.issueType === 'epic') map.set(task.id, task);
    }
    return map;
  }, [surface.items]);

  const focusProjectId = focus?.startsWith('project:') ? focus.slice('project:'.length) : undefined;
  // New work lands in the open view's project first, then in the focused one.
  const isOpenProject = (id: string | undefined) => !!id && surface.projects.some((project) => project.id === id && project.status !== 'archived');
  const targetProjectId = [viewProjectId ?? undefined, focusProjectId].find(isOpenProject);

  const openItem = (id: string) => surface.open({ kind: 'item', id });
  const [tabFocus, setTabFocus] = useState(0);

  // Every list tells the watchers, as the table and the board do.
  const updateAndNotify = (id: string, patch: Partial<Omit<TaskItem, 'id'>>) => {
    const target = tasks.find((item) => item.id === id);
    const ok = updateTask(id, patch);
    if (ok && target) {
      if (patch.status && patch.status !== target.status) notifier.notifyStatusChanged(target, patch.status);
      if (patch.assigneeId && patch.assigneeId !== target.assigneeId) notifier.notifyAssigned(target, patch.assigneeId);
    }
    return ok;
  };

  const handleQuickAdd = (event: React.FormEvent) => {
    event.preventDefault();
    const title = quickTitle.trim();
    if (!title) return;
    const projectId = targetProjectId && canCreateInProjects(currentUser) ? targetProjectId : undefined;
    addTask({
      title,
      issueType: 'task',
      priority: 'medium',
      status: 'todo',
      projectId,
      assigneeId: currentUser.id,
      sourceType: 'personal',
      sourceLabel: projectId
        ? surface.projects.find((project) => project.id === projectId)?.name ?? 'Project'
        : 'Personal To-Do',
    });
    setQuickTitle('');
    showToast('Task added', projectId ? 'Added to your project tasks.' : 'Added to My work.', 'success');
  };

  const quickAdd = (
    <form
      onSubmit={handleQuickAdd}
      className="flex h-11 items-center gap-2 rounded-md px-2.5 text-fg-3 transition-colors duration-150 hover:bg-hover focus-within:bg-hover max-md:gap-[18px] max-md:pl-0"
    >
      <Plus className="h-4 w-4 shrink-0" />
      <input
        type="text"
        value={quickTitle}
        onChange={(event) => setQuickTitle(event.target.value)}
        placeholder="Add a task..."
        aria-label="Add a task"
        className="min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-fg-3 focus:outline-none max-md:text-base"
      />
      {quickTitle.trim() && (
        <Button type="submit" size="sm">
          Add
        </Button>
      )}
    </form>
  );

  const empty = focus ? (
    <span className="inline-flex flex-col items-center gap-2">
      <span>No work matches this focus.</span>
      <Button type="button" variant="ghost" size="sm" onClick={() => surface.teams.setFocus(null)}>
        Clear focus
      </Button>
    </span>
  ) : (
    <span className="inline-flex items-center gap-1.5">
      <CheckCircle2 className="h-4 w-4 text-fg-3" aria-hidden="true" />
      {query.trim() ? 'No tasks match this search.' : 'Nothing here yet.'}
    </span>
  );

  const phoneHeader = (
    <div className="shrink-0 px-4 pt-4">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="min-w-0 flex-1 truncate text-lg font-semibold tracking-[-0.02em] text-foreground">{BUCKET_LABEL[bucket]}</h1>
        <span className="text-xs tabular-nums text-fg-3">{openCount}</span>
        {(view.type === 'table' || view.type === 'list') && (
          <PhoneTaskGroupMenu value={view.group} onChange={(group) => views.update(view.id, { group })} />
        )}
        <Button type="button" size="sm" aria-label="New task" onClick={() => setCreateOpen(true)} className="h-11">
          <Plus className="h-4 w-4" />
          <span className="max-sm:sr-only">New task</span>
        </Button>
      </div>
      <PhoneViewChips views={forPhone} current={view} onSelect={views.select} project={surface.projects.find((p) => p.id === viewProjectId)} />
      <label className="relative mt-3 block max-w-sm">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" aria-hidden="true" />
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search my work"
          aria-label="Search my work"
          className={cn(
            'h-11 w-full rounded-md border border-input bg-background pl-8 pr-3 text-sm text-foreground placeholder:text-fg-3',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
          )}
        />
      </label>
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {isPhone ? (
        phoneHeader
      ) : (
        <MyWorkHeader
          title={BUCKET_LABEL[bucket]}
          count={openCount}
          query={query}
          onQuery={setQuery}
          onCreate={() => setCreateOpen(true)}
          views={views.views}
          current={shownView}
          onSelect={views.select}
          onAdd={views.add}
          onRename={(id, name) => views.update(id, { name })}
          onDuplicate={views.duplicate}
          onDelete={(id) => {
            const name = views.views.find((v) => v.id === id)?.name ?? 'View';
            const undo = views.remove(id);
            toast(`Deleted ${name}`, {
              action: {
                label: 'Undo',
                onClick: () => {
                  undo();
                  setTabFocus((n) => n + 1);
                },
              },
            });
          }}
          focusRequest={tabFocus}
          onChangeView={(patch) => views.update(view.id, patch)}
          projects={surface.projects}
        />
      )}

      <div className={cn('min-h-0 flex-1 overflow-y-auto pb-24', isPhone ? 'px-4 py-4' : 'px-6 pb-6')}>
        {isPhone ? (
          <>
            <PhoneTaskList
              tasks={tasks}
              projects={surface.projects}
              grouping={phoneGrouping(view)}
              onOpen={openItem}
              onUpdate={updateAndNotify}
              empty={empty}
            />
            {quickAdd}
          </>
        ) : view.type === 'list' ? (
          <div className="mx-auto max-w-3xl pt-2">
            <PhoneTaskList tasks={tasks} projects={surface.projects} grouping={view.group} onOpen={openItem} onUpdate={updateAndNotify} empty={empty} />
            {quickAdd}
          </div>
        ) : timeline ? (
          <div className="isolate flex h-full min-h-0 flex-col pt-2">
            <TaskTimeline
              groups={[]}
              unlinked={[]}
              sections={timeline.sections}
              window={timeline.window}
              selectedId={selectedTaskId}
              onOpen={openItem}
              emptyText="No work with dates in this view."
              fit
            />
          </div>
        ) : view.type === 'calendar' ? (
          <WorkMonthCalendar tasks={tasks} selectedId={selectedTaskId} onOpen={openItem} />
        ) : view.type === 'board' ? (
          <div className="pt-4">
            <TaskBoard
              tasks={tasks}
              getUser={getUserById}
              epicsById={epicsById}
              selectedId={selectedTaskId}
              onOpen={openItem}
              onMove={(id, status) => {
                const target = tasks.find((item) => item.id === id);
                if (updateTask(id, { status }) && target && status !== target.status) {
                  notifier.notifyStatusChanged(target, status);
                }
              }}
              backlogInTodo
            />
          </div>
        ) : (
          <>
            <TaskListTable
              key={`${view.id}:${view.group}`}
              customTypes={customTypes}
              omitColumns={['assignee']}
              tasks={tasks}
              groups={groups}
              projects={surface.projects}
              getUser={getUserById}
              selectedId={selectedTaskId}
              onOpen={openItem}
              onToggle={(id) => {
                const target = tasks.find((item) => item.id === id);
                if (!target) return;
                const nextStatus = target.completed ? 'todo' : 'done';
                if (updateTask(id, { status: nextStatus }) && nextStatus !== target.status) {
                  notifier.notifyStatusChanged(target, nextStatus);
                }
              }}
              empty={empty}
            />
            {quickAdd}
          </>
        )}
      </div>

      <CreateWorkDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        surface={surface}
        defaults={{
          projectId: targetProjectId ?? '',
          assigneeId: currentUser.id,
        }}
        onCreated={() => showToast('Task created', 'Added to Work.', 'success')}
      />
    </div>
  );
};
