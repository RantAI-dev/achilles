import React, { useMemo, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import NumberFlow from '@number-flow/react';
import {
  ArrowRight,
  ArrowUpRight,
  Calendar,
  Check,
  Filter,
  Kanban,
  List,
  Plus,
  X,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { Button } from '../../components/ui/button';
import { Select, type SelectOption } from '../../components/ui/select';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { TaskSourceType, TaskStatus } from '../../types/achilles';

const SOURCE_OPTIONS: { id: TaskSourceType | 'all'; label: string }[] = [
  { id: 'all', label: 'All sources' },
  { id: 'personal', label: 'Personal' },
  { id: 'chat', label: 'Chat' },
  { id: 'meetings', label: 'Meetings' },
  { id: 'docs', label: 'Docs' },
  { id: 'base', label: 'Base' },
  { id: 'mail', label: 'Mail' },
];

const PRIORITY_OPTIONS: { id: 'all' | 'high' | 'medium' | 'low'; label: string }[] = [
  { id: 'all', label: 'All priorities' },
  { id: 'high', label: 'High' },
  { id: 'medium', label: 'Medium' },
  { id: 'low', label: 'Low' },
];

const STATUS_SELECT_OPTIONS: SelectOption<TaskStatus>[] = [
  { value: 'todo', label: 'To Do' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'done', label: 'Done' },
];

const PRIORITY_SELECT_OPTIONS: SelectOption<'high' | 'medium' | 'low'>[] = [
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
];

const STATUS_COLUMNS: { id: TaskStatus; label: string; next: TaskStatus; nextLabel: string }[] = [
  { id: 'todo', label: 'To Do', next: 'in_progress', nextLabel: 'Start' },
  { id: 'in_progress', label: 'In Progress', next: 'done', nextLabel: 'Complete' },
  { id: 'done', label: 'Done', next: 'todo', nextLabel: 'Reopen' },
];

export const TasksModule: React.FC = () => {
  const {
    tasks,
    projects,
    users,
    taskScope,
    activeProjectId,
    selectedTaskId,
    setSelectedTaskId,
    tasksFilter,
    setTasksFilter,
    tasksSourceFilter,
    setTasksSourceFilter,
    toggleTask,
    updateTask,
    addTask,
    navigateToEntity,
    getUserById,
    showToast,
  } = useAchilles();

  const [viewMode, setViewMode] = useState<'list' | 'board'>('list');
  const [priorityFilter, setPriorityFilter] = useState<'all' | 'high' | 'medium' | 'low'>('all');
  const [newTitle, setNewTitle] = useState('');

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? projects[0],
    [projects, activeProjectId]
  );

  const assigneeOptions = useMemo<SelectOption[]>(
    () => users.map((u) => ({ value: u.id, label: u.name })),
    [users]
  );

  const projectOptions = useMemo<SelectOption[]>(
    () => [
      { value: '__none__', label: 'Personal (No project)' },
      ...projects.map((p) => ({ value: p.id, label: p.name })),
    ],
    [projects]
  );

  const filteredTasks = useMemo(() => {
    return tasks.filter((t) => {
      if (tasksSourceFilter !== 'all' && t.sourceType !== tasksSourceFilter) return false;
      if (priorityFilter !== 'all' && t.priority !== priorityFilter) return false;

      if (taskScope === 'project') {
        return t.projectId === activeProjectId;
      }

      // My Tasks scope
      if (tasksFilter === 'completed') return t.completed;
      if (t.completed && viewMode === 'list') return false;
      if (tasksFilter === 'all') return true;
      return t.bucket === tasksFilter;
    });
  }, [tasks, taskScope, activeProjectId, tasksFilter, tasksSourceFilter, priorityFilter, viewMode]);

  const selectedTask = useMemo(
    () => (selectedTaskId ? tasks.find((t) => t.id === selectedTaskId) ?? null : null),
    [tasks, selectedTaskId]
  );

  const hasActiveFilter = tasksSourceFilter !== 'all' || priorityFilter !== 'all';

  const filterLabelMap: Record<string, string> = {
    today: 'Today',
    upcoming: 'Upcoming',
    overdue: 'Overdue',
    completed: 'Completed',
    all: 'All',
  };

  const handleQuickAdd = (e: React.FormEvent) => {
    e.preventDefault();
    const title = newTitle.trim();
    if (!title) return;

    const id = addTask({
      title,
      priority: 'medium',
      status: 'todo',
      projectId: taskScope === 'project' ? activeProjectId : undefined,
      sourceType: 'personal',
      sourceLabel: taskScope === 'project' && activeProject ? activeProject.name : 'Personal To-Do',
    });

    if (taskScope === 'my' && tasksFilter === 'completed') {
      setTasksFilter('today');
    }
    setNewTitle('');
    setSelectedTaskId(id);
    showToast(
      'Task created',
      taskScope === 'project' && activeProject
        ? `Added to ${activeProject.name}.`
        : 'Added to My Tasks.',
      'success'
    );
  };

  return (
    <div className="h-full flex flex-col bg-background overflow-hidden">
      {/* Header (flush h-14) */}
      <div className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          {taskScope === 'project' && activeProject ? (
            <>
              <span
                className="h-2.5 w-2.5 rounded-full shrink-0"
                style={{ backgroundColor: activeProject.color }}
              />
              <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
                {activeProject.name}
              </h1>
              <div className="hidden sm:flex items-center -space-x-1.5 pl-1">
                {activeProject.memberIds.slice(0, 4).map((uid) => (
                  <UserAvatar
                    key={uid}
                    user={getUserById(uid)}
                    size="xs"
                    className="ring-2 ring-card"
                  />
                ))}
              </div>
            </>
          ) : (
            <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
              My Tasks · {filterLabelMap[tasksFilter] ?? 'Today'}
            </h1>
          )}

          <span className="inline-flex items-center rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
            <NumberFlow value={filteredTasks.length} />
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {/* Hidden-until-clicked Filter Popover */}
          <Popover.Root>
            <Popover.Trigger
              className={`inline-flex items-center gap-1.5 h-9 rounded-md border px-3 text-sm font-medium transition-colors duration-150 cursor-pointer active:scale-[0.97] ${
                hasActiveFilter
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-border bg-background text-muted-foreground hover:text-foreground hover:bg-accent/60'
              }`}
            >
              <Filter className="h-4 w-4" />
              <span>Filter</span>
              {hasActiveFilter && <span className="h-2 w-2 rounded-full bg-primary" />}
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner sideOffset={6} align="end" className="z-50">
                <Popover.Popup className="w-72 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-4 space-y-3.5 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-foreground">Filter Tasks</span>
                    {hasActiveFilter && (
                      <button
                        type="button"
                        onClick={() => {
                          setTasksSourceFilter('all');
                          setPriorityFilter('all');
                        }}
                        className="text-xs text-primary hover:underline cursor-pointer"
                      >
                        Reset
                      </button>
                    )}
                  </div>

                  <div>
                    <p className="text-xs font-medium text-muted-foreground mb-1.5">
                      Source
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {SOURCE_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setTasksSourceFilter(opt.id)}
                          className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                            tasksSourceFilter === opt.id
                              ? 'bg-primary text-primary-foreground'
                              : 'bg-muted/60 text-muted-foreground hover:text-foreground'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <p className="text-xs font-medium text-muted-foreground mb-1.5">
                      Priority
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {PRIORITY_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setPriorityFilter(opt.id)}
                          className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                            priorityFilter === opt.id
                              ? 'bg-primary text-primary-foreground'
                              : 'bg-muted/60 text-muted-foreground hover:text-foreground'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          {/* List | Board Toggle */}
          <div className="h-9 flex items-center rounded-md border border-border bg-muted/60 p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('list')}
              className={`h-full inline-flex items-center gap-1.5 px-3 rounded-[5px] text-sm font-medium transition-colors duration-150 cursor-pointer active:scale-[0.97] ${
                viewMode === 'list'
                  ? 'bg-background text-primary shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <List className="h-4 w-4" />
              <span>List</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode('board')}
              className={`h-full inline-flex items-center gap-1.5 px-3 rounded-[5px] text-sm font-medium transition-colors duration-150 cursor-pointer active:scale-[0.97] ${
                viewMode === 'board'
                  ? 'bg-background text-primary shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Kanban className="h-4 w-4" />
              <span>Board</span>
            </button>
          </div>
        </div>
      </div>

      {/* Main Content + Progressive-Disclosure Details Panel */}
      <div className="flex-1 flex overflow-hidden">
        <div className="flex-1 overflow-y-auto px-6 py-4 pb-24 space-y-4">
          {/* 1-line inline quick add */}
          <form
            onSubmit={handleQuickAdd}
            className="h-10 flex items-center gap-2.5 rounded-lg border border-border bg-card px-3.5 focus-within:border-primary/60 transition-colors"
          >
            <Plus className="h-4 w-4 text-muted-foreground shrink-0" />
            <input
              type="text"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder={
                taskScope === 'project' && activeProject
                  ? `Add a task to ${activeProject.name}...`
                  : 'Add a task...'
              }
              className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
            {newTitle.trim() && (
              <Button type="submit" size="sm">
                Add
              </Button>
            )}
          </form>

          {viewMode === 'list' ? (
            <div className="rounded-lg border border-border bg-card divide-y divide-border/70">
              {filteredTasks.length === 0 ? (
                <div className="py-14 text-center text-sm text-muted-foreground">
                  No tasks match this view. Add one above or adjust your filters.
                </div>
              ) : (
                filteredTasks.map((task) => {
                  const assignee = getUserById(task.assigneeId);
                  const project = task.projectId
                    ? projects.find((p) => p.id === task.projectId)
                    : undefined;
                  const isSelected = selectedTaskId === task.id;
                  return (
                    <div
                      key={task.id}
                      onClick={() => setSelectedTaskId(task.id)}
                      className={`group px-4 py-3 flex items-center justify-between gap-3 cursor-pointer transition-colors duration-150 ${
                        isSelected ? 'bg-primary/[0.06]' : 'hover:bg-muted/35'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleTask(task.id);
                          }}
                          aria-label={task.completed ? 'Mark incomplete' : 'Mark complete'}
                          className={`h-4 w-4 rounded border flex items-center justify-center shrink-0 transition-colors cursor-pointer active:scale-[0.92] ${
                            task.completed
                              ? 'border-primary bg-primary text-primary-foreground'
                              : 'border-border bg-background hover:border-primary/60'
                          }`}
                        >
                          {task.completed && <Check className="h-3 w-3" />}
                        </button>

                        <span
                          className={`text-sm font-medium truncate ${
                            task.completed ? 'line-through text-muted-foreground' : 'text-foreground'
                          }`}
                        >
                          {task.title}
                        </span>

                        {taskScope === 'my' && project && (
                          <span className="hidden sm:inline-flex items-center gap-1.5 rounded border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium text-muted-foreground shrink-0">
                            <span
                              className="h-1.5 w-1.5 rounded-full"
                              style={{ backgroundColor: project.color }}
                            />
                            {project.name}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-3 shrink-0">
                        {task.priority === 'high' && (
                          <span className="text-xs font-medium text-rose-600 dark:text-rose-400">
                            High
                          </span>
                        )}
                        <UserAvatar user={assignee} size="xs" />
                        <span className="text-xs text-muted-foreground tabular-nums w-24 text-right truncate">
                          {task.dueDate}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {STATUS_COLUMNS.map((col) => {
                const colTasks = filteredTasks.filter((t) => t.status === col.id);
                return (
                  <div
                    key={col.id}
                    className="rounded-lg border border-border bg-muted/35 p-3 flex flex-col gap-2.5 min-h-[280px]"
                  >
                    <div className="flex items-center justify-between px-1">
                      <span className="text-sm font-semibold text-foreground">{col.label}</span>
                      <span className="rounded-md border border-border bg-card px-2 py-0.5 text-xs font-mono text-muted-foreground tabular-nums">
                        {colTasks.length}
                      </span>
                    </div>

                    {colTasks.length === 0 ? (
                      <div className="py-8 text-center text-xs text-muted-foreground/75">
                        Empty
                      </div>
                    ) : (
                      colTasks.map((task) => {
                        const assignee = getUserById(task.assigneeId);
                        const isSelected = selectedTaskId === task.id;
                        return (
                          <div
                            key={task.id}
                            onClick={() => setSelectedTaskId(task.id)}
                            className={`group rounded-lg border bg-card p-3.5 space-y-2.5 cursor-pointer transition-colors duration-150 ${
                              isSelected
                                ? 'border-primary/60 bg-primary/[0.04]'
                                : 'border-border hover:border-primary/45'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <p
                                className={`text-sm font-medium leading-snug ${
                                  task.completed
                                    ? 'line-through text-muted-foreground'
                                    : 'text-foreground'
                                }`}
                              >
                                {task.title}
                              </p>
                            </div>

                            <div className="flex items-center justify-between gap-2 pt-0.5">
                              <div className="flex items-center gap-2 min-w-0">
                                <UserAvatar user={assignee} size="xs" />
                                <span className="text-xs text-muted-foreground tabular-nums truncate">
                                  {task.dueDate}
                                </span>
                              </div>

                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  updateTask(task.id, { status: col.next });
                                }}
                                className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium text-primary opacity-0 group-hover:opacity-100 focus-within:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-primary/10 transition-opacity cursor-pointer"
                              >
                                <span>{col.nextLabel}</span>
                                <ArrowRight className="h-3 w-3" />
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Progressive-Disclosure Right-Side Task Details Panel */}
        {selectedTask && (
          <aside className="w-[350px] shrink-0 border-l border-border bg-card p-5 pb-24 flex flex-col gap-4 overflow-y-auto">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Task Details
              </span>
              <button
                type="button"
                onClick={() => setSelectedTaskId(null)}
                aria-label="Close task details"
                className="h-8 w-8 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors cursor-pointer active:scale-[0.97]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div>
              <input
                type="text"
                value={selectedTask.title}
                onChange={(e) => updateTask(selectedTask.id, { title: e.target.value })}
                className="w-full rounded-md border border-transparent hover:border-border focus:border-primary bg-transparent px-2 py-1.5 -mx-2 text-base font-semibold text-foreground focus:outline-none transition-colors"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Status</span>
                <Select
                  value={selectedTask.status}
                  onValueChange={(next) => updateTask(selectedTask.id, { status: next })}
                  options={STATUS_SELECT_OPTIONS}
                  aria-label="Task status"
                  className="w-full"
                />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Priority</span>
                <Select
                  value={selectedTask.priority}
                  onValueChange={(next) => updateTask(selectedTask.id, { priority: next })}
                  options={PRIORITY_SELECT_OPTIONS}
                  aria-label="Task priority"
                  className="w-full"
                />
              </div>
            </div>

            <div className="space-y-3.5">
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Assignee</span>
                <Select
                  value={selectedTask.assigneeId}
                  onValueChange={(next) => updateTask(selectedTask.id, { assigneeId: next })}
                  options={assigneeOptions}
                  aria-label="Task assignee"
                  className="w-full"
                />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Project</span>
                <Select
                  value={selectedTask.projectId ?? '__none__'}
                  onValueChange={(next) =>
                    updateTask(selectedTask.id, {
                      projectId: next === '__none__' ? undefined : next,
                    })
                  }
                  options={projectOptions}
                  aria-label="Task project"
                  className="w-full"
                />
              </div>

              <label className="space-y-1.5 block">
                <span className="text-xs font-medium text-muted-foreground inline-flex items-center gap-1.5">
                  <Calendar className="h-3.5 w-3.5" /> Due Date
                </span>
                <input
                  type="text"
                  value={selectedTask.dueDate}
                  onChange={(e) => updateTask(selectedTask.id, { dueDate: e.target.value })}
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:border-primary"
                />
              </label>

              <label className="space-y-1.5 block">
                <span className="text-xs font-medium text-muted-foreground block">Notes</span>
                <textarea
                  rows={4}
                  value={selectedTask.notes ?? ''}
                  onChange={(e) => updateTask(selectedTask.id, { notes: e.target.value })}
                  placeholder="Add context or links..."
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary resize-none"
                />
              </label>
            </div>

            {selectedTask.sourceModule !== 'tasks' && (
              <div className="pt-2 border-t border-border">
                <p className="text-xs font-medium text-muted-foreground mb-1.5">
                  Source
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full justify-between text-primary"
                  onClick={() =>
                    navigateToEntity(selectedTask.sourceModule, selectedTask.sourceEntityId)
                  }
                >
                  <span className="truncate">{selectedTask.sourceLabel}</span>
                  <ArrowUpRight className="h-4 w-4 shrink-0" />
                </Button>
              </div>
            )}
          </aside>
        )}
      </div>
    </div>
  );
};
