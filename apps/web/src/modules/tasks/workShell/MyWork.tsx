import React, { useMemo, useState } from 'react';
import { CheckCircle2, List, Kanban, Plus, Search } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import { cn } from '../../../lib/cn';
import { getTaskDateBucket } from '../../../lib/taskDates';
import { useAchilles } from '../../../store/AchillesContext';
import type { TasksFilter } from '../../../store/types';
import type { TaskItem } from '../../../types/achilles';
import { canCreateInProjects } from '../connectedWork/itemRules';
import { CreateWorkDialog } from '../registryWork/CreateWorkDialog';
import { useDemoWorkNotifier } from '../registryWork/demoWorkNotify';
import { isTaskArchived } from '../registryWork/workRules';
import type { WorkSurface } from '../workSurface';
import { PhoneTaskGroupMenu, PhoneTaskList, usePhoneTaskGrouping } from '../PhoneTaskList';
import { TaskBoard } from '../TaskBoard';
import { TaskListTable } from '../TaskListTable';
import { useWorkPrefs } from '../registryWork/useWorkPrefs';

const BUCKET_LABEL: Record<TasksFilter, string> = {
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
  const [view, setView] = useState<'list' | 'board'>('list');
  const [phoneGrouping, setPhoneGrouping] = usePhoneTaskGrouping();
  const [quickTitle, setQuickTitle] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const focus = surface.teams.focus;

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
    const done = (task: TaskItem) => task.completed || task.status === 'done';
    return mine.filter((task) => {
      if (q) {
        const haystack = [task.key ?? '', task.title, task.notes ?? '', ...(task.labels ?? [])].join(' ').toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      if (bucket === 'all') return true;
      if (bucket === 'completed') return done(task);
      if (done(task)) return false;
      return getTaskDateBucket(task.dueDate, task.completed, task.status) === bucket;
    });
  }, [mine, query, bucket]);

  const epicsById = useMemo(() => {
    const map = new Map<string, TaskItem>();
    for (const task of surface.items) {
      if (task.issueType === 'epic') map.set(task.id, task);
    }
    return map;
  }, [surface.items]);

  const focusProjectId = focus?.startsWith('project:') ? focus.slice('project:'.length) : undefined;

  const openItem = (id: string) => surface.open({ kind: 'item', id });

  const handleQuickAdd = (event: React.FormEvent) => {
    event.preventDefault();
    const title = quickTitle.trim();
    if (!title) return;
    const projectId = focusProjectId && canCreateInProjects(currentUser) && !isTaskArchived({ projectId: focusProjectId } as TaskItem, surface.projects)
      ? focusProjectId
      : undefined;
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

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <div className="shrink-0 px-4 pt-4 md:px-6">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="min-w-0 flex-1 truncate text-lg font-semibold tracking-[-0.02em] text-foreground">
            {BUCKET_LABEL[bucket]}
          </h1>
          <span className="text-xs tabular-nums text-fg-3">{tasks.length}</span>
          {!isPhone && (
            <SegmentedControl<'list' | 'board'>
              size="sm"
              value={view}
              onValueChange={setView}
              ariaLabel="My work view"
              options={[
                { value: 'list', label: 'List', icon: <List className="h-3.5 w-3.5" /> },
                { value: 'board', label: 'Board', icon: <Kanban className="h-3.5 w-3.5" /> },
              ]}
            />
          )}
          {isPhone && <PhoneTaskGroupMenu value={phoneGrouping} onChange={setPhoneGrouping} />}
          <Button type="button" size="sm" aria-label="New task" onClick={() => setCreateOpen(true)} className="h-8 max-md:h-11">
            <Plus className="h-4 w-4" />
            <span className="max-sm:sr-only">New task</span>
          </Button>
        </div>
        <label className="relative mt-3 block max-w-sm">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search my work"
            aria-label="Search my work"
            className={cn(
              'h-9 w-full rounded-md border border-input bg-background pl-8 pr-3 text-sm text-foreground placeholder:text-fg-3',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11',
            )}
          />
        </label>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 pb-24 md:px-6">
        {isPhone ? (
          <>
            <PhoneTaskList
              tasks={tasks}
              projects={surface.projects}
              grouping={phoneGrouping}
              onOpen={openItem}
              onUpdate={(id, patch) => {
                const target = tasks.find((item) => item.id === id);
                const ok = updateTask(id, patch);
                if (ok && target) {
                  if (patch.status && patch.status !== target.status) {
                    notifier.notifyStatusChanged(target, patch.status);
                  }
                  if (patch.assigneeId && patch.assigneeId !== target.assigneeId) {
                    notifier.notifyAssigned(target, patch.assigneeId);
                  }
                }
                return ok;
              }}
              empty={empty}
            />
            {quickAdd}
          </>
        ) : view === 'board' ? (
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
        ) : (
          <>
            <TaskListTable
              customTypes={customTypes}
              omitColumns={['assignee']}
              tasks={tasks}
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
          projectId: focusProjectId && surface.projects.some((project) => project.id === focusProjectId && project.status !== 'archived')
            ? focusProjectId
            : '',
          assigneeId: currentUser.id,
        }}
        onCreated={() => showToast('Task created', 'Added to Work.', 'success')}
      />
    </div>
  );
};
