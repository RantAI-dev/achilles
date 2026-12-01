import React, { useMemo, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import NumberFlow from '@number-flow/react';
import {
  AlertOctagon,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  Bookmark,
  Bug,
  Calendar,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Filter,
  GitBranch,
  Kanban,
  Layers,
  List,
  MessageSquare,
  Minus,
  Play,
  Plus,
  Search,
  Send,
  X,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { Select, type SelectOption } from '../../components/ui/select';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type {
  TaskIssueType,
  TaskItem,
  TaskPriority,
  TaskSourceType,
  TaskSprint,
  TaskStatus,
} from '../../types/achilles';

type ProjectViewTab = 'board' | 'backlog' | 'list' | 'timeline';
type MyViewTab = 'list' | 'board';

const SOURCE_OPTIONS: { id: TaskSourceType | 'all'; label: string }[] = [
  { id: 'all', label: 'All sources' },
  { id: 'personal', label: 'Personal' },
  { id: 'chat', label: 'Chat' },
  { id: 'meetings', label: 'Meetings' },
  { id: 'docs', label: 'Docs' },
  { id: 'base', label: 'Base' },
  { id: 'mail', label: 'Mail' },
];

const ISSUE_TYPE_FILTER_OPTIONS: { id: TaskIssueType | 'all'; label: string }[] = [
  { id: 'all', label: 'All types' },
  { id: 'epic', label: 'Epic' },
  { id: 'story', label: 'Story' },
  { id: 'task', label: 'Task' },
  { id: 'bug', label: 'Bug' },
];

const PRIORITY_FILTER_OPTIONS: { id: TaskPriority | 'all'; label: string }[] = [
  { id: 'all', label: 'All priorities' },
  { id: 'urgent', label: 'Urgent' },
  { id: 'high', label: 'High' },
  { id: 'medium', label: 'Medium' },
  { id: 'low', label: 'Low' },
];

const STATUS_SELECT_OPTIONS: SelectOption<TaskStatus>[] = [
  { value: 'backlog', label: 'Backlog' },
  { value: 'todo', label: 'To Do' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'in_review', label: 'In Review' },
  { value: 'done', label: 'Done' },
];

const PRIORITY_SELECT_OPTIONS: SelectOption<TaskPriority>[] = [
  { value: 'urgent', label: 'Urgent' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
];

const ISSUE_TYPE_SELECT_OPTIONS: SelectOption<TaskIssueType>[] = [
  { value: 'epic', label: 'Epic' },
  { value: 'story', label: 'Story' },
  { value: 'task', label: 'Task' },
  { value: 'bug', label: 'Bug' },
];

const STORY_POINTS_OPTIONS: SelectOption[] = [
  { value: '__none__', label: 'Unestimated' },
  { value: '1', label: '1 pt' },
  { value: '2', label: '2 pts' },
  { value: '3', label: '3 pts' },
  { value: '5', label: '5 pts' },
  { value: '8', label: '8 pts' },
  { value: '13', label: '13 pts' },
];

const BOARD_COLUMNS: { id: TaskStatus; label: string; dotClass: string; next: TaskStatus; nextLabel: string }[] = [
  { id: 'todo', label: 'To Do', dotClass: 'bg-muted-foreground/60', next: 'in_progress', nextLabel: 'Start' },
  { id: 'in_progress', label: 'In Progress', dotClass: 'bg-primary', next: 'in_review', nextLabel: 'Review' },
  { id: 'in_review', label: 'In Review', dotClass: 'bg-amber-500', next: 'done', nextLabel: 'Done' },
  { id: 'done', label: 'Done', dotClass: 'bg-emerald-500', next: 'todo', nextLabel: 'Reopen' },
];

const STATUS_BADGE_STYLES: Record<TaskStatus, string> = {
  backlog: 'border-border bg-muted/60 text-muted-foreground',
  todo: 'border-border bg-background text-foreground',
  in_progress: 'border-primary/35 bg-primary/10 text-primary',
  in_review: 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  done: 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
};

const STATUS_LABELS: Record<TaskStatus, string> = {
  backlog: 'Backlog',
  todo: 'To Do',
  in_progress: 'In Progress',
  in_review: 'In Review',
  done: 'Done',
};

const QUICK_LABELS = ['frontend', 'design', 'release', 'mobile', 'ops'];

const IssueTypeIcon: React.FC<{ type?: TaskIssueType; className?: string }> = ({
  type = 'task',
  className = 'h-3.5 w-3.5',
}) => {
  if (type === 'epic') {
    return <Layers className={`${className} text-amber-600 dark:text-amber-400 shrink-0`} />;
  }
  if (type === 'story') {
    return <Bookmark className={`${className} text-emerald-600 dark:text-emerald-400 shrink-0`} />;
  }
  if (type === 'bug') {
    return <Bug className={`${className} text-rose-600 dark:text-rose-400 shrink-0`} />;
  }
  return <CheckSquare className={`${className} text-sky-600 dark:text-sky-400 shrink-0`} />;
};

const PriorityIndicator: React.FC<{ priority: TaskPriority; showLabel?: boolean }> = ({
  priority,
  showLabel = false,
}) => {
  const config: Record<TaskPriority, { label: string; cls: string; Icon: React.FC<{ className?: string }> }> = {
    urgent: { label: 'Urgent', cls: 'text-rose-600 dark:text-rose-400', Icon: AlertOctagon },
    high: { label: 'High', cls: 'text-amber-600 dark:text-amber-400', Icon: ArrowUp },
    medium: { label: 'Medium', cls: 'text-sky-600 dark:text-sky-400', Icon: Minus },
    low: { label: 'Low', cls: 'text-muted-foreground', Icon: ArrowDown },
  };
  const { label, cls, Icon } = config[priority];
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-medium ${cls}`} title={`Priority: ${label}`}>
      <Icon className="h-3.5 w-3.5 shrink-0" />
      {showLabel && <span>{label}</span>}
    </span>
  );
};

function parseDecDay(value?: string, fallback = 1): number {
  if (!value) return fallback;
  const lower = value.toLowerCase();
  if (lower.includes('today') || lower.includes('yesterday')) return 1;
  if (lower.includes('tomorrow')) return 2;
  const match = value.match(/dec\s*(\d{1,2})/i);
  if (match) {
    const day = Number.parseInt(match[1], 10);
    if (!Number.isNaN(day)) return Math.min(28, Math.max(1, day));
  }
  return fallback;
}

function getTimelineBarGeometry(startDate?: string, dueDate?: string) {
  const startDay = parseDecDay(startDate, 1);
  const rawEnd = parseDecDay(dueDate, Math.min(28, startDay + 5));
  const endDay = Math.max(startDay + 1, rawEnd);
  const leftPct = ((startDay - 1) / 28) * 100;
  const widthPct = Math.max(8, ((endDay - startDay + 1) / 28) * 100);
  return {
    left: `${Math.min(92, leftPct).toFixed(1)}%`,
    width: `${Math.min(100 - Math.min(92, leftPct), widthPct).toFixed(1)}%`,
  };
}

export const TasksModule: React.FC = () => {
  const {
    tasks,
    projects,
    sprints,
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
    startSprint,
    completeSprint,
    createSprint,
    toggleTaskSubtask,
    addTaskSubtask,
    addTaskComment,
    navigateToEntity,
    getUserById,
    showToast,
  } = useAchilles();

  const [projectView, setProjectView] = useState<ProjectViewTab>('board');
  const [myView, setMyView] = useState<MyViewTab>('list');
  const [searchQuery, setSearchQuery] = useState('');
  const [issueTypeFilter, setIssueTypeFilter] = useState<TaskIssueType | 'all'>('all');
  const [priorityFilter, setPriorityFilter] = useState<TaskPriority | 'all'>('all');
  const [assigneeFilter, setAssigneeFilter] = useState<string>('all');

  const [quickTitle, setQuickTitle] = useState('');
  const [collapsedEpics, setCollapsedEpics] = useState<Record<string, boolean>>({});

  // Create Sprint inline form state
  const [createSprintOpen, setCreateSprintOpen] = useState(false);
  const [newSprintName, setNewSprintName] = useState('');
  const [newSprintGoal, setNewSprintGoal] = useState('');

  // Drawer interactive inputs
  const [subtaskInput, setSubtaskInput] = useState('');
  const [commentInput, setCommentInput] = useState('');

  // Create Issue Dialog state
  const [createIssueOpen, setCreateIssueOpen] = useState(false);
  const [draftType, setDraftType] = useState<TaskIssueType>('story');
  const [draftProjectId, setDraftProjectId] = useState<string>(activeProjectId);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftNotes, setDraftNotes] = useState('');
  const [draftStatus, setDraftStatus] = useState<TaskStatus>('todo');
  const [draftPriority, setDraftPriority] = useState<TaskPriority>('medium');
  const [draftAssigneeId, setDraftAssigneeId] = useState<string>(users[0]?.id ?? 'u-alex');
  const [draftSprintId, setDraftSprintId] = useState<string>('__backlog__');
  const [draftEpicId, setDraftEpicId] = useState<string>('__none__');
  const [draftPoints, setDraftPoints] = useState<string>('3');
  const [draftDueDate, setDraftDueDate] = useState('Dec 10');
  const [draftLabels, setDraftLabels] = useState<string[]>(['frontend']);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? projects[0],
    [projects, activeProjectId]
  );

  const projectSprints = useMemo(
    () => sprints.filter((s) => s.projectId === activeProjectId),
    [sprints, activeProjectId]
  );

  const activeSprint = useMemo(
    () => projectSprints.find((s) => s.status === 'active') ?? null,
    [projectSprints]
  );

  const plannedSprints = useMemo(
    () => projectSprints.filter((s) => s.status === 'planned'),
    [projectSprints]
  );

  const assigneeOptions = useMemo<SelectOption[]>(
    () => users.map((u) => ({ value: u.id, label: u.name })),
    [users]
  );

  const projectOptions = useMemo<SelectOption[]>(
    () => [
      { value: '__none__', label: 'Personal (No project)' },
      ...projects.map((p) => ({ value: p.id, label: `${p.key} · ${p.name}` })),
    ],
    [projects]
  );

  const epicsById = useMemo(() => {
    const map = new Map<string, TaskItem>();
    for (const t of tasks) {
      if (t.issueType === 'epic') map.set(t.id, t);
    }
    return map;
  }, [tasks]);

  const tasksByKey = useMemo(() => {
    const map = new Map<string, TaskItem>();
    for (const t of tasks) {
      if (t.key) map.set(t.key, t);
    }
    return map;
  }, [tasks]);

  const filteredTasks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tasks.filter((t) => {
      if (tasksSourceFilter !== 'all' && t.sourceType !== tasksSourceFilter) return false;
      if (issueTypeFilter !== 'all' && (t.issueType ?? 'task') !== issueTypeFilter) return false;
      if (priorityFilter !== 'all' && t.priority !== priorityFilter) return false;
      if (assigneeFilter !== 'all' && t.assigneeId !== assigneeFilter) return false;
      if (q) {
        const matchTitle = t.title.toLowerCase().includes(q);
        const matchKey = t.key?.toLowerCase().includes(q) ?? false;
        const matchLabel = t.labels?.some((l) => l.toLowerCase().includes(q)) ?? false;
        if (!matchTitle && !matchKey && !matchLabel) return false;
      }

      if (taskScope === 'project') {
        return t.projectId === activeProjectId;
      }

      // My Tasks scope excludes Epic parent containers
      if (t.issueType === 'epic') return false;
      if (tasksFilter === 'completed') return t.completed;
      if (t.completed && myView === 'list') return false;
      if (tasksFilter === 'all') return true;
      return t.bucket === tasksFilter;
    });
  }, [
    tasks,
    searchQuery,
    tasksSourceFilter,
    issueTypeFilter,
    priorityFilter,
    assigneeFilter,
    taskScope,
    activeProjectId,
    tasksFilter,
    myView,
  ]);

  // Project scope metrics & slices
  const projectOpenIssuesCount = useMemo(
    () =>
      tasks.filter(
        (t) => t.projectId === activeProjectId && t.issueType !== 'epic' && !t.completed
      ).length,
    [tasks, activeProjectId]
  );

  const activeSprintIssues = useMemo(() => {
    if (!activeSprint) return [];
    return filteredTasks.filter(
      (t) => t.sprintId === activeSprint.id && t.issueType !== 'epic'
    );
  }, [filteredTasks, activeSprint]);

  const sprintPointsStats = useMemo(() => {
    if (!activeSprint) return { donePts: 0, totalPts: 0, pct: 0 };
    const allSprintIssues = tasks.filter(
      (t) => t.sprintId === activeSprint.id && t.issueType !== 'epic'
    );
    const totalPts = allSprintIssues.reduce((sum, t) => sum + (t.storyPoints ?? 0), 0);
    const donePts = allSprintIssues
      .filter((t) => t.status === 'done' || t.completed)
      .reduce((sum, t) => sum + (t.storyPoints ?? 0), 0);
    const pct = totalPts > 0 ? Math.round((donePts / totalPts) * 100) : 0;
    return { donePts, totalPts, pct };
  }, [tasks, activeSprint]);

  const selectedTask = useMemo(
    () => (selectedTaskId ? tasks.find((t) => t.id === selectedTaskId) ?? null : null),
    [tasks, selectedTaskId]
  );

  const selectedTaskSprints = useMemo(() => {
    if (!selectedTask?.projectId) return [];
    return sprints.filter((s) => s.projectId === selectedTask.projectId && s.status !== 'completed');
  }, [sprints, selectedTask]);

  const selectedTaskEpics = useMemo(() => {
    if (!selectedTask?.projectId) return [];
    return tasks.filter(
      (t) => t.projectId === selectedTask.projectId && t.issueType === 'epic' && t.id !== selectedTask.id
    );
  }, [tasks, selectedTask]);

  const hasActiveFilter =
    tasksSourceFilter !== 'all' ||
    issueTypeFilter !== 'all' ||
    priorityFilter !== 'all' ||
    assigneeFilter !== 'all';

  const filterLabelMap: Record<string, string> = {
    today: 'Today',
    upcoming: 'Upcoming',
    overdue: 'Overdue',
    completed: 'Completed',
    all: 'All',
  };

  const openCreateIssueDialog = () => {
    const targetProjId = taskScope === 'project' ? activeProjectId : projects[0]?.id ?? 'proj-website';
    const projActiveSprint = sprints.find(
      (s) => s.projectId === targetProjId && s.status === 'active'
    );
    const projEpic = tasks.find((t) => t.projectId === targetProjId && t.issueType === 'epic');
    setDraftProjectId(targetProjId);
    setDraftType('story');
    setDraftTitle('');
    setDraftNotes('');
    setDraftStatus('todo');
    setDraftPriority('medium');
    setDraftAssigneeId(users[0]?.id ?? 'u-alex');
    setDraftSprintId(projActiveSprint?.id ?? '__backlog__');
    setDraftEpicId(projEpic?.id ?? '__none__');
    setDraftPoints('3');
    setDraftDueDate('Dec 10');
    setDraftLabels(['frontend']);
    setCreateIssueOpen(true);
  };

  const handleQuickAdd = (e: React.FormEvent) => {
    e.preventDefault();
    const title = quickTitle.trim();
    if (!title) return;

    const id = addTask({
      title,
      issueType: 'task',
      priority: 'medium',
      status: 'todo',
      storyPoints: taskScope === 'project' ? 2 : undefined,
      sprintId: taskScope === 'project' ? activeSprint?.id : undefined,
      projectId: taskScope === 'project' ? activeProjectId : undefined,
      sourceType: 'personal',
      sourceLabel: taskScope === 'project' && activeProject ? activeProject.name : 'Personal To-Do',
    });

    if (taskScope === 'my' && tasksFilter === 'completed') {
      setTasksFilter('today');
    }
    setQuickTitle('');
    setSelectedTaskId(id);
    showToast(
      'Issue created',
      taskScope === 'project' && activeProject
        ? `Added to ${activeProject.name}${activeSprint ? ` (${activeSprint.name})` : ''}.`
        : 'Added to My Tasks.',
      'success'
    );
  };

  const handleCreateIssueSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const title = draftTitle.trim();
    if (!title) return;
    const proj = projects.find((p) => p.id === draftProjectId);
    const pointsNum = draftPoints === '__none__' ? undefined : Number.parseInt(draftPoints, 10);
    const newId = addTask({
      title,
      issueType: draftType,
      notes: draftNotes.trim() || undefined,
      status: draftType === 'epic' ? (draftStatus === 'backlog' ? 'todo' : draftStatus) : draftStatus,
      priority: draftPriority,
      assigneeId: draftAssigneeId,
      projectId: draftProjectId === '__none__' ? undefined : draftProjectId,
      sprintId:
        draftType === 'epic' || draftSprintId === '__backlog__' ? undefined : draftSprintId,
      epicId: draftType === 'epic' || draftEpicId === '__none__' ? undefined : draftEpicId,
      storyPoints: Number.isNaN(pointsNum ?? NaN) ? undefined : pointsNum,
      labels: draftLabels,
      dueDate: draftDueDate.trim() || 'Dec 10',
      sourceType: 'personal',
      sourceLabel: proj ? proj.name : 'Personal To-Do',
    });
    setCreateIssueOpen(false);
    setSelectedTaskId(newId);
    showToast('Issue created', `${title} added to ${proj ? proj.name : 'My Tasks'}.`, 'success');
  };

  const handleCreateSprintSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    createSprint(
      activeProjectId,
      newSprintName || `Sprint ${projectSprints.length + 1}`,
      newSprintGoal
    );
    setNewSprintName('');
    setNewSprintGoal('');
    setCreateSprintOpen(false);
  };

  const getSprintSelectOptions = (projectId: string): SelectOption[] => [
    { value: '__backlog__', label: 'Backlog' },
    ...sprints
      .filter((s) => s.projectId === projectId && s.status !== 'completed')
      .map((s) => ({
        value: s.id,
        label: s.status === 'active' ? `${s.name} (Active)` : s.name,
      })),
  ];

  const handleMoveToSprint = (task: TaskItem, nextSprintValue: string) => {
    if (nextSprintValue === '__backlog__') {
      updateTask(task.id, { sprintId: undefined, status: 'backlog' });
      showToast('Moved to Backlog', `${task.key ?? task.title} moved to Backlog.`, 'info');
    } else {
      const targetSpr = sprints.find((s) => s.id === nextSprintValue);
      updateTask(task.id, {
        sprintId: nextSprintValue,
        status: task.status === 'backlog' ? 'todo' : task.status,
      });
      showToast(
        'Sprint updated',
        `${task.key ?? task.title} moved to ${targetSpr?.name ?? 'Sprint'}.`,
        'success'
      );
    }
  };

  const renderIssueCard = (task: TaskItem, colNext?: { next: TaskStatus; nextLabel: string }) => {
    const assignee = getUserById(task.assigneeId);
    const parentEpic = task.epicId ? epicsById.get(task.epicId) : undefined;
    const isSelected = selectedTaskId === task.id;
    const subtasksTotal = task.subtasks?.length ?? 0;
    const subtasksDone = task.subtasks?.filter((s) => s.done).length ?? 0;
    const commentsCount = task.comments?.length ?? 0;

    return (
      <div
        key={task.id}
        onClick={() => setSelectedTaskId(task.id)}
        className={`group rounded-lg border bg-card p-3 space-y-2.5 cursor-pointer transition-[border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
          isSelected
            ? 'border-primary/60 bg-primary/[0.04]'
            : 'border-border hover:border-primary/45'
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <IssueTypeIcon type={task.issueType} />
            {task.key && (
              <span className="text-xs font-mono font-medium text-muted-foreground tracking-tight">
                {task.key}
              </span>
            )}
          </div>
          <PriorityIndicator priority={task.priority} />
        </div>

        <p
          className={`text-sm font-medium leading-snug ${
            task.completed ? 'line-through text-muted-foreground' : 'text-foreground'
          }`}
        >
          {task.title}
        </p>

        {(parentEpic || (task.labels && task.labels.length > 0)) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {parentEpic && (
              <span className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300 max-w-full truncate">
                <Layers className="h-3 w-3 shrink-0" />
                <span className="truncate">{parentEpic.title}</span>
              </span>
            )}
            {task.labels?.slice(0, 2).map((lbl) => (
              <span
                key={lbl}
                className="inline-flex items-center rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground"
              >
                {lbl}
              </span>
            ))}
          </div>
        )}

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <div className="flex items-center gap-2 min-w-0">
            <UserAvatar user={assignee} size="xs" />
            {subtasksTotal > 0 && (
              <span className="inline-flex items-center gap-1 text-xs font-mono text-muted-foreground tabular-nums">
                <CheckSquare className="h-3 w-3" />
                {subtasksDone}/{subtasksTotal}
              </span>
            )}
            {commentsCount > 0 && (
              <span className="inline-flex items-center gap-1 text-xs font-mono text-muted-foreground tabular-nums">
                <MessageSquare className="h-3 w-3" />
                {commentsCount}
              </span>
            )}
            {task.storyPoints !== undefined && (
              <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-mono font-medium text-foreground/80 tabular-nums">
                {task.storyPoints} pts
              </span>
            )}
          </div>

          {colNext && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                updateTask(task.id, { status: colNext.next });
              }}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium text-primary [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-primary/10 transition-opacity duration-150 cursor-pointer active:scale-[0.97]"
            >
              <span>{colNext.nextLabel}</span>
              <ArrowRight className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>
    );
  };

  const renderDenseListTable = (items: TaskItem[]) => (
    <div className="rounded-lg border border-border bg-card overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-border bg-muted/40 text-xs font-medium text-muted-foreground">
              <th className="py-2.5 pl-4 pr-2 w-24">Key</th>
              <th className="py-2.5 px-2 w-12 text-center">Type</th>
              <th className="py-2.5 px-3">Title &amp; Epic</th>
              <th className="py-2.5 px-2 w-36">Status</th>
              <th className="py-2.5 px-2 w-24">Priority</th>
              <th className="py-2.5 px-2 w-16 text-right">Pts</th>
              <th className="py-2.5 px-2 w-32">Assignee</th>
              <th className="py-2.5 pl-2 pr-4 w-36 text-right">Due / Source</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/70">
            {items.length === 0 ? (
              <tr>
                <td colSpan={8} className="py-12 text-center text-sm text-muted-foreground">
                  No issues match this view. Create one above or adjust your filters.
                </td>
              </tr>
            ) : (
              items.map((task) => {
                const assignee = getUserById(task.assigneeId);
                const parentEpic = task.epicId ? epicsById.get(task.epicId) : undefined;
                const project = task.projectId
                  ? projects.find((p) => p.id === task.projectId)
                  : undefined;
                const isSelected = selectedTaskId === task.id;
                return (
                  <tr
                    key={task.id}
                    onClick={() => setSelectedTaskId(task.id)}
                    className={`cursor-pointer transition-colors duration-150 ${
                      isSelected ? 'bg-primary/[0.06]' : 'hover:bg-muted/35'
                    }`}
                  >
                    <td className="py-2.5 pl-4 pr-2 align-middle">
                      <div className="flex items-center gap-2">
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
                        <span className="text-xs font-mono text-muted-foreground tabular-nums">
                          {task.key ?? '—'}
                        </span>
                      </div>
                    </td>

                    <td className="py-2.5 px-2 align-middle text-center">
                      <span className="inline-flex items-center justify-center" title={task.issueType ?? 'task'}>
                        <IssueTypeIcon type={task.issueType} className="h-4 w-4" />
                      </span>
                    </td>

                    <td className="py-2.5 px-3 align-middle min-w-[240px]">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span
                          className={`text-sm font-medium ${
                            task.completed ? 'line-through text-muted-foreground' : 'text-foreground'
                          }`}
                        >
                          {task.title}
                        </span>
                        {parentEpic && (
                          <span className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                            <Layers className="h-3 w-3 shrink-0" />
                            {parentEpic.key}
                          </span>
                        )}
                        {taskScope === 'my' && project && (
                          <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                            <span
                              className="h-1.5 w-1.5 rounded-full"
                              style={{ backgroundColor: project.color }}
                            />
                            {project.key}
                          </span>
                        )}
                      </div>
                    </td>

                    <td
                      className="py-2.5 px-2 align-middle"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Select
                        size="sm"
                        value={task.status}
                        onValueChange={(next) => updateTask(task.id, { status: next })}
                        options={STATUS_SELECT_OPTIONS}
                        aria-label="Issue status"
                        className="w-32"
                      />
                    </td>

                    <td className="py-2.5 px-2 align-middle">
                      <PriorityIndicator priority={task.priority} showLabel />
                    </td>

                    <td className="py-2.5 px-2 align-middle text-right">
                      {task.storyPoints !== undefined ? (
                        <span className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-xs font-mono text-muted-foreground tabular-nums">
                          {task.storyPoints}
                        </span>
                      ) : (
                        <span className="text-xs text-muted-foreground/50">—</span>
                      )}
                    </td>

                    <td className="py-2.5 px-2 align-middle">
                      <div className="flex items-center gap-2 min-w-0">
                        <UserAvatar user={assignee} size="xs" />
                        <span className="text-sm text-foreground/85 truncate">
                          {assignee.name.split(' ')[0]}
                        </span>
                      </div>
                    </td>

                    <td className="py-2.5 pl-2 pr-4 align-middle text-right">
                      <div className="text-xs text-muted-foreground tabular-nums truncate">
                        {task.dueDate}
                      </div>
                      {task.sourceModule !== 'tasks' && (
                        <div className="text-[11px] text-muted-foreground/75 truncate">
                          {task.sourceLabel}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );

  // Sprint Backlog Groups
  const renderBacklogSection = (
    title: string,
    sprint: TaskSprint | null,
    items: TaskItem[],
    actionNode?: React.ReactNode
  ) => {
    const totalPts = items.reduce((sum, t) => sum + (t.storyPoints ?? 0), 0);
    return (
      <div className="rounded-lg border border-border bg-card overflow-hidden">
        <div className="px-4 py-3 border-b border-border bg-muted/30 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-semibold text-foreground">{title}</span>
              {sprint?.status === 'active' && (
                <span className="rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                  Active Sprint
                </span>
              )}
              {sprint?.status === 'planned' && (
                <span className="rounded-full border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                  Planned
                </span>
              )}
              {sprint && (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {sprint.startDate} – {sprint.endDate}
                </span>
              )}
              <span className="rounded border border-border bg-background px-1.5 py-0.5 text-xs font-mono text-muted-foreground tabular-nums">
                {items.length} issues · {totalPts} pts
              </span>
            </div>
            {sprint?.goal && (
              <p className="mt-0.5 text-xs text-muted-foreground truncate">{sprint.goal}</p>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">{actionNode}</div>
        </div>

        <div className="divide-y divide-border/70">
          {items.length === 0 ? (
            <div className="py-7 text-center text-sm text-muted-foreground">
              No issues in {title}. Move items here using the sprint selector on any row.
            </div>
          ) : (
            items.map((task) => {
              const assignee = getUserById(task.assigneeId);
              const parentEpic = task.epicId ? epicsById.get(task.epicId) : undefined;
              const isSelected = selectedTaskId === task.id;
              return (
                <div
                  key={task.id}
                  onClick={() => setSelectedTaskId(task.id)}
                  className={`px-4 py-2.5 flex items-center justify-between gap-3 cursor-pointer transition-colors duration-150 ${
                    isSelected ? 'bg-primary/[0.06]' : 'hover:bg-muted/35'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <IssueTypeIcon type={task.issueType} />
                    <span className="text-xs font-mono text-muted-foreground shrink-0 w-16">
                      {task.key ?? '—'}
                    </span>
                    <span
                      className={`text-sm font-medium truncate ${
                        task.completed ? 'line-through text-muted-foreground' : 'text-foreground'
                      }`}
                    >
                      {task.title}
                    </span>
                    {parentEpic && (
                      <span className="hidden md:inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300 shrink-0">
                        <Layers className="h-3 w-3" />
                        {parentEpic.key}
                      </span>
                    )}
                  </div>

                  <div
                    className="flex items-center gap-2.5 shrink-0"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <span
                      className={`hidden sm:inline-flex items-center rounded border px-2 py-0.5 text-[11px] font-medium ${STATUS_BADGE_STYLES[task.status]}`}
                    >
                      {STATUS_LABELS[task.status]}
                    </span>
                    <PriorityIndicator priority={task.priority} />
                    {task.storyPoints !== undefined && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-mono text-muted-foreground tabular-nums w-11 text-center">
                        {task.storyPoints}p
                      </span>
                    )}
                    <UserAvatar user={assignee} size="xs" />
                    <Select
                      size="sm"
                      value={task.sprintId ?? '__backlog__'}
                      onValueChange={(next) => handleMoveToSprint(task, next)}
                      options={getSprintSelectOptions(activeProjectId)}
                      aria-label="Move issue to sprint"
                      className="w-36"
                    />
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    );
  };

  // Timeline Groups by Epics
  const timelineGroups = useMemo(() => {
    const projectIssues = filteredTasks;
    const epics = projectIssues.filter((t) => t.issueType === 'epic');
    const children = projectIssues.filter((t) => t.issueType !== 'epic');

    const groups = epics.map((epic) => {
      const epicChildren = children.filter((c) => c.epicId === epic.id);
      const allProjectChildren = tasks.filter(
        (c) => c.projectId === activeProjectId && c.epicId === epic.id && c.issueType !== 'epic'
      );
      const doneCount = allProjectChildren.filter((c) => c.completed || c.status === 'done').length;
      const pct =
        allProjectChildren.length > 0
          ? Math.round((doneCount / allProjectChildren.length) * 100)
          : epic.completed
            ? 100
            : 0;
      return { epic, children: epicChildren, pct, totalCount: allProjectChildren.length };
    });

    const epicIdSet = new Set(epics.map((e) => e.id));
    const unlinked = children.filter((c) => !c.epicId || !epicIdSet.has(c.epicId));
    return { groups, unlinked };
  }, [filteredTasks, tasks, activeProjectId]);

  const currentTabIsBoard =
    (taskScope === 'project' && projectView === 'board') ||
    (taskScope === 'my' && myView === 'board');

  const currentTabIsList =
    (taskScope === 'project' && projectView === 'list') ||
    (taskScope === 'my' && myView === 'list');

  return (
    <div className="h-full flex flex-col bg-background overflow-hidden">
      {/* Header (flush h-14) */}
      <div className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          {taskScope === 'project' && activeProject ? (
            <>
              <span
                className="h-2.5 w-2.5 rounded-full shrink-0"
                style={{ backgroundColor: activeProject.color }}
              />
              <span className="rounded border border-border bg-muted/60 px-1.5 py-0.5 text-xs font-mono font-semibold text-foreground shrink-0">
                {activeProject.key}
              </span>
              <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
                {activeProject.name}
              </h1>
              <span className="inline-flex items-center rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
                <NumberFlow value={projectOpenIssuesCount} />
              </span>
            </>
          ) : (
            <>
              <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
                My Tasks · {filterLabelMap[tasksFilter] ?? 'Today'}
              </h1>
              <span className="inline-flex items-center rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
                <NumberFlow value={filteredTasks.length} />
              </span>
            </>
          )}
        </div>

        {/* Center: View Tabs */}
        {taskScope === 'project' ? (
          <div className="h-9 hidden lg:flex items-center rounded-md border border-border bg-muted/60 p-0.5 shrink-0">
            {(
              [
                { id: 'board', label: 'Board', Icon: Kanban },
                { id: 'backlog', label: 'Backlog', Icon: Layers },
                { id: 'list', label: 'List', Icon: List },
                { id: 'timeline', label: 'Timeline', Icon: GitBranch },
              ] as const
            ).map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setProjectView(id)}
                className={`h-full inline-flex items-center gap-1.5 px-3 rounded-[5px] text-sm font-medium transition-[background-color,color] duration-150 cursor-pointer active:scale-[0.97] ${
                  projectView === id
                    ? 'bg-background text-primary shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{label}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="h-9 flex items-center rounded-md border border-border bg-muted/60 p-0.5 shrink-0">
            <button
              type="button"
              onClick={() => setMyView('list')}
              className={`h-full inline-flex items-center gap-1.5 px-3 rounded-[5px] text-sm font-medium transition-[background-color,color] duration-150 cursor-pointer active:scale-[0.97] ${
                myView === 'list'
                  ? 'bg-background text-primary shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <List className="h-3.5 w-3.5" />
              <span>List</span>
            </button>
            <button
              type="button"
              onClick={() => setMyView('board')}
              className={`h-full inline-flex items-center gap-1.5 px-3 rounded-[5px] text-sm font-medium transition-[background-color,color] duration-150 cursor-pointer active:scale-[0.97] ${
                myView === 'board'
                  ? 'bg-background text-primary shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Kanban className="h-3.5 w-3.5" />
              <span>Board</span>
            </button>
          </div>
        )}

        {/* Right: Search, Filter Popover, Create Issue */}
        <div className="flex items-center gap-2 shrink-0">
          <div className="relative hidden sm:block">
            <Search className="h-4 w-4 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search key, title..."
              className="h-9 w-44 rounded-md border border-input bg-background pl-8 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
            />
          </div>

          <Popover.Root>
            <Popover.Trigger
              className={`inline-flex items-center gap-1.5 h-9 rounded-md border px-3 text-sm font-medium transition-[background-color,border-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97] ${
                hasActiveFilter
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-border bg-background text-muted-foreground hover:text-foreground hover:bg-accent/60'
              }`}
            >
              <Filter className="h-4 w-4" />
              <span className="hidden md:inline">Filter</span>
              {hasActiveFilter && <span className="h-2 w-2 rounded-full bg-primary" />}
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner sideOffset={6} align="end" className="z-50">
                <Popover.Popup className="w-80 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-4 space-y-3.5 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-foreground">Filter Issues</span>
                    {hasActiveFilter && (
                      <button
                        type="button"
                        onClick={() => {
                          setTasksSourceFilter('all');
                          setIssueTypeFilter('all');
                          setPriorityFilter('all');
                          setAssigneeFilter('all');
                        }}
                        className="text-xs text-primary hover:underline cursor-pointer"
                      >
                        Reset all
                      </button>
                    )}
                  </div>

                  <div>
                    <p className="text-xs font-medium text-muted-foreground mb-1.5">Issue Type</p>
                    <div className="flex flex-wrap gap-1.5">
                      {ISSUE_TYPE_FILTER_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setIssueTypeFilter(opt.id)}
                          className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                            issueTypeFilter === opt.id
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
                    <p className="text-xs font-medium text-muted-foreground mb-1.5">Priority</p>
                    <div className="flex flex-wrap gap-1.5">
                      {PRIORITY_FILTER_OPTIONS.map((opt) => (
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

                  <div>
                    <p className="text-xs font-medium text-muted-foreground mb-1.5">Assignee</p>
                    <Select
                      size="sm"
                      value={assigneeFilter}
                      onValueChange={setAssigneeFilter}
                      options={[
                        { value: 'all', label: 'All assignees' },
                        ...assigneeOptions,
                      ]}
                      aria-label="Filter by assignee"
                      className="w-full"
                    />
                  </div>

                  <div>
                    <p className="text-xs font-medium text-muted-foreground mb-1.5">Source</p>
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
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          <Button size="sm" onClick={openCreateIssueDialog} className="h-9">
            <Plus className="h-4 w-4" />
            <span>Create Issue</span>
          </Button>
        </div>
      </div>

      {/* Responsive Project View Bar for narrow screens */}
      {taskScope === 'project' && (
        <div className="lg:hidden px-6 py-2 border-b border-border bg-card flex items-center gap-1 overflow-x-auto shrink-0">
          {(
            [
              { id: 'board', label: 'Board', Icon: Kanban },
              { id: 'backlog', label: 'Backlog', Icon: Layers },
              { id: 'list', label: 'List', Icon: List },
              { id: 'timeline', label: 'Timeline', Icon: GitBranch },
            ] as const
          ).map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setProjectView(id)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium transition-colors cursor-pointer ${
                projectView === id
                  ? 'bg-primary/10 text-primary'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      )}

      {/* Main Content + Right-Side Issue Drawer */}
      <div className="flex-1 flex overflow-hidden">
        <div className="flex-1 overflow-y-auto px-6 py-4 pb-24 space-y-4">
          {/* PROJECT BOARD VIEW (Active Sprint) */}
          {taskScope === 'project' && projectView === 'board' && (
            <>
              {activeSprint ? (
                <div className="rounded-lg border border-border bg-card px-4 py-3 flex flex-wrap items-center justify-between gap-4">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2.5 flex-wrap">
                      <span className="text-sm font-semibold text-foreground">
                        {activeSprint.name}
                      </span>
                      <span className="rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                        Active Sprint
                      </span>
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {activeSprint.startDate} – {activeSprint.endDate}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground truncate">{activeSprint.goal}</p>
                  </div>

                  <div className="flex items-center gap-4 shrink-0">
                    <div className="w-40 space-y-1">
                      <div className="flex items-center justify-between text-xs tabular-nums">
                        <span className="text-muted-foreground">Story Points</span>
                        <span className="font-mono font-medium text-foreground">
                          {sprintPointsStats.donePts} / {sprintPointsStats.totalPts} pts
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
                        <div
                          className="h-full bg-emerald-500 transition-[width] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]"
                          style={{ width: `${sprintPointsStats.pct}%` }}
                        />
                      </div>
                    </div>

                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => completeSprint(activeSprint.id)}
                    >
                      Complete Sprint
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="rounded-lg border border-border bg-card px-4 py-3 flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-semibold text-foreground">No active sprint</p>
                    <p className="text-xs text-muted-foreground">
                      Start a planned sprint or create a new one from the Backlog tab.
                    </p>
                  </div>
                  <Button size="sm" variant="outline" onClick={() => setProjectView('backlog')}>
                    Go to Backlog
                  </Button>
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3.5">
                {BOARD_COLUMNS.map((col) => {
                  const colTasks = activeSprintIssues.filter((t) => t.status === col.id);
                  const colPts = colTasks.reduce((s, t) => s + (t.storyPoints ?? 0), 0);
                  return (
                    <div
                      key={col.id}
                      className="rounded-lg border border-border bg-muted/35 p-3 flex flex-col gap-2.5 min-h-[320px]"
                    >
                      <div className="flex items-center justify-between px-1">
                        <div className="flex items-center gap-2">
                          <span className={`h-2 w-2 rounded-full ${col.dotClass}`} />
                          <span className="text-sm font-semibold text-foreground">{col.label}</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs font-mono text-muted-foreground tabular-nums">
                            {colPts}p
                          </span>
                          <span className="rounded-md border border-border bg-card px-2 py-0.5 text-xs font-mono text-muted-foreground tabular-nums">
                            {colTasks.length}
                          </span>
                        </div>
                      </div>

                      {colTasks.length === 0 ? (
                        <div className="py-10 text-center text-xs text-muted-foreground/75">
                          No issues
                        </div>
                      ) : (
                        colTasks.map((task) =>
                          renderIssueCard(task, { next: col.next, nextLabel: col.nextLabel })
                        )
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {/* MY TASKS BOARD VIEW */}
          {taskScope === 'my' && currentTabIsBoard && (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3.5">
              {BOARD_COLUMNS.map((col) => {
                const colTasks = filteredTasks.filter((t) =>
                  col.id === 'todo'
                    ? t.status === 'todo' || t.status === 'backlog'
                    : t.status === col.id
                );
                return (
                  <div
                    key={col.id}
                    className="rounded-lg border border-border bg-muted/35 p-3 flex flex-col gap-2.5 min-h-[320px]"
                  >
                    <div className="flex items-center justify-between px-1">
                      <div className="flex items-center gap-2">
                        <span className={`h-2 w-2 rounded-full ${col.dotClass}`} />
                        <span className="text-sm font-semibold text-foreground">{col.label}</span>
                      </div>
                      <span className="rounded-md border border-border bg-card px-2 py-0.5 text-xs font-mono text-muted-foreground tabular-nums">
                        {colTasks.length}
                      </span>
                    </div>

                    {colTasks.length === 0 ? (
                      <div className="py-10 text-center text-xs text-muted-foreground/75">
                        Empty
                      </div>
                    ) : (
                      colTasks.map((task) =>
                        renderIssueCard(task, { next: col.next, nextLabel: col.nextLabel })
                      )
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* PROJECT BACKLOG VIEW */}
          {taskScope === 'project' && projectView === 'backlog' && (
            <div className="space-y-4">
              {activeSprint &&
                renderBacklogSection(
                  activeSprint.name,
                  activeSprint,
                  filteredTasks.filter(
                    (t) => t.sprintId === activeSprint.id && t.issueType !== 'epic'
                  ),
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => completeSprint(activeSprint.id)}
                  >
                    Complete Sprint
                  </Button>
                )}

              {plannedSprints.map((spr) =>
                renderBacklogSection(
                  spr.name,
                  spr,
                  filteredTasks.filter((t) => t.sprintId === spr.id && t.issueType !== 'epic'),
                  <Button
                    variant="default"
                    size="sm"
                    onClick={() => startSprint(spr.id)}
                  >
                    <Play className="h-3.5 w-3.5" />
                    <span>Start Sprint</span>
                  </Button>
                )
              )}

              {renderBacklogSection(
                'Backlog',
                null,
                filteredTasks.filter(
                  (t) =>
                    t.issueType !== 'epic' &&
                    (!t.sprintId || !projectSprints.some((s) => s.id === t.sprintId && s.status !== 'completed'))
                ),
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setCreateSprintOpen((o) => !o)}
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Create Sprint</span>
                </Button>
              )}

              {createSprintOpen && (
                <form
                  onSubmit={handleCreateSprintSubmit}
                  className="rounded-lg border border-border bg-card p-4 flex flex-wrap items-end gap-3"
                >
                  <label className="space-y-1 flex-1 min-w-[180px]">
                    <span className="text-xs font-medium text-muted-foreground block">
                      Sprint Name
                    </span>
                    <input
                      type="text"
                      autoFocus
                      value={newSprintName}
                      onChange={(e) => setNewSprintName(e.target.value)}
                      placeholder={`Sprint ${projectSprints.length + 1}`}
                      className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:border-primary"
                    />
                  </label>
                  <label className="space-y-1 flex-[2] min-w-[240px]">
                    <span className="text-xs font-medium text-muted-foreground block">
                      Sprint Goal
                    </span>
                    <input
                      type="text"
                      value={newSprintGoal}
                      onChange={(e) => setNewSprintGoal(e.target.value)}
                      placeholder="What does this sprint aim to ship?"
                      className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:border-primary"
                    />
                  </label>
                  <div className="flex items-center gap-2">
                    <Button type="submit" size="sm" className="h-9">
                      Add Sprint
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-9"
                      onClick={() => setCreateSprintOpen(false)}
                    >
                      Cancel
                    </Button>
                  </div>
                </form>
              )}
            </div>
          )}

          {/* LIST VIEW (My Tasks List OR Project List) */}
          {currentTabIsList && (
            <>
              <form
                onSubmit={handleQuickAdd}
                className="h-10 flex items-center gap-2.5 rounded-lg border border-border bg-card px-3.5 focus-within:border-primary/60 transition-colors"
              >
                <Plus className="h-4 w-4 text-muted-foreground shrink-0" />
                <input
                  type="text"
                  value={quickTitle}
                  onChange={(e) => setQuickTitle(e.target.value)}
                  placeholder={
                    taskScope === 'project' && activeProject
                      ? `Quick-add an issue to ${activeProject.name}...`
                      : 'Add a task...'
                  }
                  className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
                />
                {quickTitle.trim() && (
                  <Button type="submit" size="sm">
                    Add
                  </Button>
                )}
              </form>

              {renderDenseListTable(filteredTasks)}
            </>
          )}

          {/* PROJECT TIMELINE (ROADMAP) VIEW */}
          {taskScope === 'project' && projectView === 'timeline' && (
            <div className="rounded-lg border border-border bg-card overflow-hidden">
              {/* Timeline Week Columns Header */}
              <div className="grid grid-cols-[280px_1fr] border-b border-border bg-muted/40">
                <div className="px-4 py-2.5 text-xs font-semibold text-muted-foreground border-r border-border">
                  Epics &amp; Issues
                </div>
                <div className="grid grid-cols-4 divide-x divide-border text-xs font-medium text-muted-foreground">
                  <div className="px-3 py-2.5">Week 1 (Dec 1–7)</div>
                  <div className="px-3 py-2.5">Week 2 (Dec 8–14)</div>
                  <div className="px-3 py-2.5">Week 3 (Dec 15–21)</div>
                  <div className="px-3 py-2.5">Week 4 (Dec 22–28)</div>
                </div>
              </div>

              {timelineGroups.groups.length === 0 && timelineGroups.unlinked.length === 0 ? (
                <div className="py-12 text-center text-sm text-muted-foreground">
                  No roadmap epics or issues match the active filters.
                </div>
              ) : (
                <div className="divide-y divide-border/70">
                  {timelineGroups.groups.map(({ epic, children, pct, totalCount }) => {
                    const isCollapsed = collapsedEpics[epic.id] ?? false;
                    const epicGeom = getTimelineBarGeometry(epic.startDate, epic.dueDate);
                    return (
                      <React.Fragment key={epic.id}>
                        {/* Epic Row */}
                        <div
                          onClick={() => setSelectedTaskId(epic.id)}
                          className={`grid grid-cols-[280px_1fr] items-center cursor-pointer transition-colors ${
                            selectedTaskId === epic.id ? 'bg-primary/[0.06]' : 'bg-muted/20 hover:bg-muted/40'
                          }`}
                        >
                          <div className="px-3 py-3 border-r border-border flex items-center justify-between gap-2 min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setCollapsedEpics((prev) => ({
                                    ...prev,
                                    [epic.id]: !isCollapsed,
                                  }));
                                }}
                                aria-label={isCollapsed ? 'Expand epic' : 'Collapse epic'}
                                className="h-5 w-5 rounded hover:bg-accent inline-flex items-center justify-center text-muted-foreground cursor-pointer shrink-0"
                              >
                                {isCollapsed ? (
                                  <ChevronRight className="h-3.5 w-3.5" />
                                ) : (
                                  <ChevronDown className="h-3.5 w-3.5" />
                                )}
                              </button>
                              <IssueTypeIcon type="epic" />
                              <span className="text-xs font-mono text-muted-foreground shrink-0">
                                {epic.key}
                              </span>
                              <span className="text-sm font-semibold text-foreground truncate">
                                {epic.title}
                              </span>
                            </div>
                            <span className="text-xs font-mono text-muted-foreground tabular-nums shrink-0">
                              {pct}%
                            </span>
                          </div>

                          <div className="relative h-11 grid grid-cols-4 divide-x divide-border/50 items-center">
                            <div className="h-full" />
                            <div className="h-full" />
                            <div className="h-full" />
                            <div className="h-full" />
                            <div
                              style={{ left: epicGeom.left, width: epicGeom.width }}
                              className="absolute h-6 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 flex items-center justify-between gap-2 overflow-hidden"
                            >
                              <span className="text-xs font-medium text-amber-800 dark:text-amber-200 truncate">
                                {epic.title}
                              </span>
                              <span className="text-[11px] font-mono text-amber-700 dark:text-amber-300 tabular-nums shrink-0">
                                {totalCount} issues
                              </span>
                            </div>
                          </div>
                        </div>

                        {/* Child Issues */}
                        {!isCollapsed &&
                          children.map((child) => {
                            const childGeom = getTimelineBarGeometry(child.startDate, child.dueDate);
                            const barStyle =
                              child.status === 'done'
                                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-800 dark:text-emerald-200'
                                : child.status === 'in_review'
                                  ? 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-200'
                                  : child.status === 'in_progress'
                                    ? 'border-primary/40 bg-primary/15 text-primary'
                                    : 'border-border bg-muted/70 text-foreground';
                            return (
                              <div
                                key={child.id}
                                onClick={() => setSelectedTaskId(child.id)}
                                className={`grid grid-cols-[280px_1fr] items-center cursor-pointer transition-colors ${
                                  selectedTaskId === child.id
                                    ? 'bg-primary/[0.06]'
                                    : 'hover:bg-muted/30'
                                }`}
                              >
                                <div className="pl-9 pr-3 py-2.5 border-r border-border flex items-center gap-2 min-w-0">
                                  <IssueTypeIcon type={child.issueType} />
                                  <span className="text-xs font-mono text-muted-foreground shrink-0">
                                    {child.key}
                                  </span>
                                  <span className="text-sm text-foreground truncate">
                                    {child.title}
                                  </span>
                                </div>

                                <div className="relative h-10 grid grid-cols-4 divide-x divide-border/40 items-center">
                                  <div className="h-full" />
                                  <div className="h-full" />
                                  <div className="h-full" />
                                  <div className="h-full" />
                                  <div
                                    style={{ left: childGeom.left, width: childGeom.width }}
                                    className={`absolute h-5 rounded border px-2 flex items-center gap-1.5 overflow-hidden ${barStyle}`}
                                  >
                                    <span className="text-[11px] font-medium truncate">
                                      {child.key} · {STATUS_LABELS[child.status]}
                                    </span>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                      </React.Fragment>
                    );
                  })}

                  {timelineGroups.unlinked.length > 0 && (
                    <>
                      <div className="grid grid-cols-[280px_1fr] bg-muted/20">
                        <div className="px-4 py-2 text-xs font-semibold text-muted-foreground border-r border-border">
                          Other Project Issues
                        </div>
                        <div className="grid grid-cols-4 divide-x divide-border/50" />
                      </div>
                      {timelineGroups.unlinked.map((child) => {
                        const childGeom = getTimelineBarGeometry(child.startDate, child.dueDate);
                        return (
                          <div
                            key={child.id}
                            onClick={() => setSelectedTaskId(child.id)}
                            className="grid grid-cols-[280px_1fr] items-center cursor-pointer hover:bg-muted/30"
                          >
                            <div className="pl-6 pr-3 py-2.5 border-r border-border flex items-center gap-2 min-w-0">
                              <IssueTypeIcon type={child.issueType} />
                              <span className="text-xs font-mono text-muted-foreground shrink-0">
                                {child.key}
                              </span>
                              <span className="text-sm text-foreground truncate">{child.title}</span>
                            </div>
                            <div className="relative h-10 grid grid-cols-4 divide-x divide-border/40 items-center">
                              <div className="h-full" />
                              <div className="h-full" />
                              <div className="h-full" />
                              <div className="h-full" />
                              <div
                                style={{ left: childGeom.left, width: childGeom.width }}
                                className="absolute h-5 rounded border border-border bg-muted/70 px-2 flex items-center overflow-hidden"
                              >
                                <span className="text-[11px] font-medium text-foreground truncate">
                                  {child.key}
                                </span>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Rich Right-Side Issue Drawer (w-[420px], progressive disclosure) */}
        {selectedTask && (
          <aside className="w-[420px] shrink-0 border-l border-border bg-card p-5 pb-24 flex flex-col gap-4 overflow-y-auto">
            {/* Top Bar */}
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-foreground capitalize">
                  <IssueTypeIcon type={selectedTask.issueType} />
                  <span>{selectedTask.issueType ?? 'task'}</span>
                </span>
                {selectedTask.key && (
                  <span className="text-xs font-mono font-semibold text-muted-foreground">
                    {selectedTask.key}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setSelectedTaskId(null)}
                aria-label="Close issue details"
                className="h-8 w-8 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors cursor-pointer active:scale-[0.97]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Editable Title */}
            <div>
              <input
                type="text"
                value={selectedTask.title}
                onChange={(e) => updateTask(selectedTask.id, { title: e.target.value })}
                className="w-full rounded-md border border-transparent hover:border-border focus:border-primary bg-transparent px-2 py-1.5 -mx-2 text-base font-semibold text-foreground focus:outline-none transition-colors"
              />
            </div>

            {/* Blocked By Badge + Source Link */}
            {(selectedTask.blockedByKey || selectedTask.sourceModule !== 'tasks') && (
              <div className="flex flex-wrap items-center gap-2">
                {selectedTask.blockedByKey && (
                  <button
                    type="button"
                    onClick={() => {
                      const blocker = tasksByKey.get(selectedTask.blockedByKey!);
                      if (blocker) setSelectedTaskId(blocker.id);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-md border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-500/15 transition-colors cursor-pointer"
                  >
                    <AlertOctagon className="h-3.5 w-3.5" />
                    <span>Blocked by {selectedTask.blockedByKey}</span>
                  </button>
                )}

                {selectedTask.sourceModule !== 'tasks' && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 px-2.5 text-xs text-primary"
                    onClick={() =>
                      navigateToEntity(selectedTask.sourceModule, selectedTask.sourceEntityId)
                    }
                  >
                    <span className="truncate">Open in {selectedTask.sourceLabel}</span>
                    <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
                  </Button>
                )}
              </div>
            )}

            {/* Editable Description */}
            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-muted-foreground block">Description</span>
              <textarea
                rows={3}
                value={selectedTask.notes ?? ''}
                onChange={(e) => updateTask(selectedTask.id, { notes: e.target.value })}
                placeholder="Add acceptance criteria, links, or context..."
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary resize-none"
              />
            </label>

            {/* Structured Metadata Grid */}
            <div className="grid grid-cols-2 gap-3 pt-1">
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Status</span>
                <Select
                  value={selectedTask.status}
                  onValueChange={(next) => updateTask(selectedTask.id, { status: next })}
                  options={STATUS_SELECT_OPTIONS}
                  aria-label="Issue status"
                  className="w-full"
                />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Priority</span>
                <Select
                  value={selectedTask.priority}
                  onValueChange={(next) => updateTask(selectedTask.id, { priority: next })}
                  options={PRIORITY_SELECT_OPTIONS}
                  aria-label="Issue priority"
                  className="w-full"
                />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Type</span>
                <Select
                  value={selectedTask.issueType ?? 'task'}
                  onValueChange={(next) => updateTask(selectedTask.id, { issueType: next })}
                  options={ISSUE_TYPE_SELECT_OPTIONS}
                  aria-label="Issue type"
                  className="w-full"
                />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Story Points</span>
                <Select
                  value={
                    selectedTask.storyPoints !== undefined
                      ? String(selectedTask.storyPoints)
                      : '__none__'
                  }
                  onValueChange={(next) =>
                    updateTask(selectedTask.id, {
                      storyPoints:
                        next === '__none__' ? undefined : Number.parseInt(next, 10),
                    })
                  }
                  options={STORY_POINTS_OPTIONS}
                  aria-label="Story points"
                  className="w-full"
                />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Assignee</span>
                <Select
                  value={selectedTask.assigneeId}
                  onValueChange={(next) => updateTask(selectedTask.id, { assigneeId: next })}
                  options={assigneeOptions}
                  aria-label="Assignee"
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
                      sprintId: undefined,
                      epicId: undefined,
                    })
                  }
                  options={projectOptions}
                  aria-label="Project"
                  className="w-full"
                />
              </div>

              {selectedTask.projectId && selectedTask.issueType !== 'epic' && (
                <>
                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-muted-foreground block">Sprint</span>
                    <Select
                      value={selectedTask.sprintId ?? '__backlog__'}
                      onValueChange={(next) =>
                        updateTask(selectedTask.id, {
                          sprintId: next === '__backlog__' ? undefined : next,
                        })
                      }
                      options={[
                        { value: '__backlog__', label: 'Backlog' },
                        ...selectedTaskSprints.map((s) => ({
                          value: s.id,
                          label: s.status === 'active' ? `${s.name} (Active)` : s.name,
                        })),
                      ]}
                      aria-label="Sprint"
                      className="w-full"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-muted-foreground block">
                      Parent Epic
                    </span>
                    <Select
                      value={selectedTask.epicId ?? '__none__'}
                      onValueChange={(next) =>
                        updateTask(selectedTask.id, {
                          epicId: next === '__none__' ? undefined : next,
                        })
                      }
                      options={[
                        { value: '__none__', label: 'None' },
                        ...selectedTaskEpics.map((ep) => ({
                          value: ep.id,
                          label: `${ep.key ?? ''} ${ep.title}`.trim(),
                        })),
                      ]}
                      aria-label="Parent epic"
                      className="w-full"
                    />
                  </div>
                </>
              )}

              <label className="space-y-1.5 block">
                <span className="text-xs font-medium text-muted-foreground inline-flex items-center gap-1">
                  <Calendar className="h-3.5 w-3.5" /> Start Date
                </span>
                <input
                  type="text"
                  value={selectedTask.startDate ?? ''}
                  onChange={(e) => updateTask(selectedTask.id, { startDate: e.target.value })}
                  placeholder="Dec 1"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:border-primary"
                />
              </label>

              <label className="space-y-1.5 block">
                <span className="text-xs font-medium text-muted-foreground inline-flex items-center gap-1">
                  <Calendar className="h-3.5 w-3.5" /> Due Date
                </span>
                <input
                  type="text"
                  value={selectedTask.dueDate}
                  onChange={(e) => updateTask(selectedTask.id, { dueDate: e.target.value })}
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:border-primary"
                />
              </label>
            </div>

            {/* Subtasks Section */}
            <div className="pt-3 border-t border-border space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Subtasks
                </span>
                <span className="text-xs font-mono text-muted-foreground tabular-nums">
                  {selectedTask.subtasks?.filter((s) => s.done).length ?? 0}/
                  {selectedTask.subtasks?.length ?? 0} completed
                </span>
              </div>

              {(selectedTask.subtasks?.length ?? 0) > 0 && (
                <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
                  <div
                    className="h-full bg-emerald-500 transition-[width] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]"
                    style={{
                      width: `${Math.round(
                        ((selectedTask.subtasks?.filter((s) => s.done).length ?? 0) /
                          (selectedTask.subtasks?.length || 1)) *
                          100
                      )}%`,
                    }}
                  />
                </div>
              )}

              <div className="space-y-1.5">
                {(selectedTask.subtasks ?? []).map((st) => (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => toggleTaskSubtask(selectedTask.id, st.id)}
                    className="w-full flex items-center gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-muted/50 transition-colors cursor-pointer"
                  >
                    <span
                      className={`h-4 w-4 rounded border flex items-center justify-center shrink-0 transition-colors ${
                        st.done
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-border bg-background'
                      }`}
                    >
                      {st.done && <Check className="h-3 w-3" />}
                    </span>
                    <span
                      className={`text-sm ${
                        st.done ? 'line-through text-muted-foreground' : 'text-foreground'
                      }`}
                    >
                      {st.title}
                    </span>
                  </button>
                ))}
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!subtaskInput.trim()) return;
                  addTaskSubtask(selectedTask.id, subtaskInput);
                  setSubtaskInput('');
                }}
                className="flex items-center gap-2"
              >
                <input
                  type="text"
                  value={subtaskInput}
                  onChange={(e) => setSubtaskInput(e.target.value)}
                  placeholder="+ Add subtask..."
                  className="flex-1 h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />
                {subtaskInput.trim() && (
                  <Button type="submit" size="sm" variant="outline" className="h-9">
                    Add
                  </Button>
                )}
              </form>
            </div>

            {/* Comments & Activity Section */}
            <div className="pt-3 border-t border-border space-y-3">
              <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground block">
                Comments &amp; Activity ({selectedTask.comments?.length ?? 0})
              </span>

              <div className="space-y-2.5">
                {(selectedTask.comments ?? []).map((cmt) => {
                  const author = getUserById(cmt.authorId);
                  return (
                    <div
                      key={cmt.id}
                      className="rounded-md border border-border/80 bg-muted/25 p-2.5 space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <UserAvatar user={author} size="xs" />
                          <span className="text-xs font-semibold text-foreground truncate">
                            {author.name}
                          </span>
                        </div>
                        <span className="text-[11px] font-mono text-muted-foreground shrink-0">
                          {cmt.timestamp}
                        </span>
                      </div>
                      <p className="text-sm text-foreground/90 leading-snug">{cmt.content}</p>
                    </div>
                  );
                })}
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!commentInput.trim()) return;
                  addTaskComment(selectedTask.id, commentInput);
                  setCommentInput('');
                }}
                className="flex items-center gap-2"
              >
                <input
                  type="text"
                  value={commentInput}
                  onChange={(e) => setCommentInput(e.target.value)}
                  placeholder="Add a comment..."
                  className="flex-1 h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />
                <Button
                  type="submit"
                  size="sm"
                  disabled={!commentInput.trim()}
                  className="h-9 px-3"
                  aria-label="Post comment"
                >
                  <Send className="h-3.5 w-3.5" />
                </Button>
              </form>
            </div>
          </aside>
        )}
      </div>

      {/* Create Issue Modal (Base UI Dialog) */}
      <Dialog open={createIssueOpen} onOpenChange={setCreateIssueOpen}>
        <DialogContent
          title="Create Issue"
          description="Add an Epic, Story, Task, or Bug to your project sprint or personal backlog."
          className="max-w-xl"
        >
          <form onSubmit={handleCreateIssueSubmit} className="p-5 space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Project</span>
                <Select
                  value={draftProjectId}
                  onValueChange={(next) => {
                    setDraftProjectId(next);
                    const nextActiveSprint = sprints.find(
                      (s) => s.projectId === next && s.status === 'active'
                    );
                    setDraftSprintId(nextActiveSprint?.id ?? '__backlog__');
                    setDraftEpicId('__none__');
                  }}
                  options={projectOptions}
                  aria-label="Issue project"
                  className="w-full"
                />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Issue Type</span>
                <Select
                  value={draftType}
                  onValueChange={setDraftType}
                  options={ISSUE_TYPE_SELECT_OPTIONS}
                  aria-label="Issue type"
                  className="w-full"
                />
              </div>
            </div>

            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-muted-foreground block">Title</span>
              <input
                type="text"
                autoFocus
                required
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                placeholder="e.g. Polish pricing table mobile breakpoints"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
              />
            </label>

            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-muted-foreground block">Description</span>
              <textarea
                rows={3}
                value={draftNotes}
                onChange={(e) => setDraftNotes(e.target.value)}
                placeholder="Context, acceptance criteria, or related links..."
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary resize-none"
              />
            </label>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Status</span>
                <Select
                  value={draftStatus}
                  onValueChange={setDraftStatus}
                  options={STATUS_SELECT_OPTIONS}
                  aria-label="Issue status"
                  className="w-full"
                />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Priority</span>
                <Select
                  value={draftPriority}
                  onValueChange={setDraftPriority}
                  options={PRIORITY_SELECT_OPTIONS}
                  aria-label="Issue priority"
                  className="w-full"
                />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Story Points</span>
                <Select
                  value={draftPoints}
                  onValueChange={setDraftPoints}
                  options={STORY_POINTS_OPTIONS}
                  aria-label="Story points"
                  className="w-full"
                />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Assignee</span>
                <Select
                  value={draftAssigneeId}
                  onValueChange={setDraftAssigneeId}
                  options={assigneeOptions}
                  aria-label="Assignee"
                  className="w-full"
                />
              </div>

              {draftProjectId !== '__none__' && draftType !== 'epic' && (
                <>
                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-muted-foreground block">Sprint</span>
                    <Select
                      value={draftSprintId}
                      onValueChange={setDraftSprintId}
                      options={getSprintSelectOptions(draftProjectId)}
                      aria-label="Sprint"
                      className="w-full"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-muted-foreground block">
                      Parent Epic
                    </span>
                    <Select
                      value={draftEpicId}
                      onValueChange={setDraftEpicId}
                      options={[
                        { value: '__none__', label: 'None' },
                        ...tasks
                          .filter((t) => t.projectId === draftProjectId && t.issueType === 'epic')
                          .map((ep) => ({
                            value: ep.id,
                            label: `${ep.key ?? ''} ${ep.title}`.trim(),
                          })),
                      ]}
                      aria-label="Parent epic"
                      className="w-full"
                    />
                  </div>
                </>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Labels</span>
                <div className="flex flex-wrap gap-1.5">
                  {QUICK_LABELS.map((lbl) => {
                    const active = draftLabels.includes(lbl);
                    return (
                      <button
                        key={lbl}
                        type="button"
                        onClick={() =>
                          setDraftLabels((prev) =>
                            prev.includes(lbl) ? prev.filter((l) => l !== lbl) : [...prev, lbl]
                          )
                        }
                        className={`rounded-md border px-2 py-1 text-xs font-medium transition-colors cursor-pointer ${
                          active
                            ? 'border-primary/40 bg-primary/10 text-primary'
                            : 'border-border bg-muted/40 text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        {lbl}
                      </button>
                    );
                  })}
                </div>
              </div>

              <label className="space-y-1.5 block">
                <span className="text-xs font-medium text-muted-foreground block">Due Date</span>
                <input
                  type="text"
                  value={draftDueDate}
                  onChange={(e) => setDraftDueDate(e.target.value)}
                  placeholder="Dec 10"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:border-primary"
                />
              </label>
            </div>

            <div className="pt-2 border-t border-border flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setCreateIssueOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={!draftTitle.trim()}>
                Create Issue
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
};
