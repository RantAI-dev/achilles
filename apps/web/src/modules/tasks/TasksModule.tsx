import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import NumberFlow from '@number-flow/react';
import {
  AlertCircle,
  AlertOctagon,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  Bookmark,
  Bug,
  Calendar,
  Check,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Filter,
  Flag,
  GitBranch,
  Inbox,
  Kanban,
  Layers,
  List,
  Lock,
  MessageSquare,
  Minus,
  Play,
  Plus,
  Send,
  Settings,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { DatePicker } from '../../components/ui/date-picker';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { SearchInput } from '../../components/ui/SearchInput';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { Select, type SelectOption } from '../../components/ui/select';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import {
  canManageProject,
  canTriageProject,
  canViewProject,
  getCollaboratorIdsForGuest,
} from '../../lib/permissions';
import {
  WORKSPACE_TODAY_ISO,
  addDaysIso,
  compareByDueDate,
  computeTimelineWindow,
  formatDateRange,
  formatTaskDueDate,
  getTaskDateBucket,
  isTaskDueToday,
  isTaskOverdue,
} from '../../lib/taskDates';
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
type TaskSortOption = 'default' | 'due_date' | 'priority';

const SORT_SELECT_OPTIONS: SelectOption<TaskSortOption>[] = [
  { value: 'default', label: 'Sort: Default' },
  { value: 'due_date', label: 'Sort: Due Date' },
  { value: 'priority', label: 'Sort: Priority' },
];

const PRIORITY_RANK: Record<TaskPriority, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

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
  { value: 'triage', label: 'In Triage' },
  { value: 'backlog', label: 'Backlog' },
  { value: 'todo', label: 'To Do' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'in_review', label: 'In Review' },
  { value: 'done', label: 'Done' },
  { value: 'declined', label: 'Declined' },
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

const REPORT_TYPE_SELECT_OPTIONS: SelectOption<TaskIssueType>[] = [
  { value: 'bug', label: 'Bug' },
  { value: 'task', label: 'Task' },
  { value: 'story', label: 'Story' },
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
  triage: 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  backlog: 'border-border bg-muted/60 text-muted-foreground',
  todo: 'border-border bg-background text-foreground',
  in_progress: 'border-primary/35 bg-primary/10 text-primary',
  in_review: 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  done: 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  declined: 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300',
};

const STATUS_LABELS: Record<TaskStatus, string> = {
  triage: 'In Triage',
  backlog: 'Backlog',
  todo: 'To Do',
  in_progress: 'In Progress',
  in_review: 'In Review',
  done: 'Done',
  declined: 'Declined',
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

const TaskDueBadge: React.FC<{
  dueDate?: string;
  completed?: boolean;
  status?: TaskStatus;
  includeOverduePrefix?: boolean;
  compact?: boolean;
}> = ({ dueDate, completed, status, includeOverduePrefix = true, compact = false }) => {
  const overdue = isTaskOverdue(dueDate, completed, status);
  const dueToday = isTaskDueToday(dueDate, completed, status);
  const label = formatTaskDueDate(dueDate, { completed, status, includeOverduePrefix });

  if (overdue) {
    return (
      <span
        className={`inline-flex items-center gap-1 rounded border border-red-500/20 bg-red-500/10 text-red-600 dark:text-red-400 font-medium tabular-nums shrink-0 ${
          compact ? 'px-1.5 py-0.5 text-[11px]' : 'px-2 py-0.5 text-xs'
        }`}
        title={dueDate || label}
      >
        <AlertCircle className="h-3 w-3 shrink-0" />
        <span>{label}</span>
      </span>
    );
  }

  if (dueToday) {
    return (
      <span
        className={`inline-flex items-center gap-1 rounded border border-amber-500/20 bg-amber-500/10 text-amber-600 dark:text-amber-400 font-medium tabular-nums shrink-0 ${
          compact ? 'px-1.5 py-0.5 text-[11px]' : 'px-2 py-0.5 text-xs'
        }`}
        title={dueDate || label}
      >
        <Clock className="h-3 w-3 shrink-0" />
        <span>{label}</span>
      </span>
    );
  }

  return (
    <span
      className={`text-muted-foreground tabular-nums shrink-0 ${
        compact ? 'text-[11px]' : 'text-xs'
      } ${!dueDate ? 'opacity-70' : ''}`}
      title={dueDate || 'No due date'}
    >
      {label}
    </span>
  );
};

const DueDatePresetPills: React.FC<{
  value: string;
  onChange: (nextIso: string) => void;
  sprintEndDate?: string;
}> = ({ value, onChange, sprintEndDate }) => {
  const todayIso = WORKSPACE_TODAY_ISO;
  const tomorrowIso = addDaysIso(WORKSPACE_TODAY_ISO, 1);
  const plus3Iso = addDaysIso(WORKSPACE_TODAY_ISO, 3);

  const presets: Array<{ label: string; iso: string; disabled?: boolean }> = [
    { label: 'Today', iso: todayIso },
    { label: 'Tomorrow', iso: tomorrowIso },
    { label: '+3d', iso: plus3Iso },
  ];
  if (sprintEndDate !== undefined) {
    presets.push({
      label: 'End of Sprint',
      iso: sprintEndDate || addDaysIso(WORKSPACE_TODAY_ISO, 13),
      disabled: !sprintEndDate,
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-1">
      {presets.map((p) => {
        const active = value === p.iso && !p.disabled;
        return (
          <button
            key={p.label}
            type="button"
            disabled={p.disabled}
            onClick={() => onChange(p.iso)}
            className={`rounded border px-1.5 py-0.5 text-[11px] font-medium transition-[background-color,border-color,color,transform] duration-150 cursor-pointer active:scale-[0.97] disabled:opacity-45 disabled:pointer-events-none ${
              active
                ? 'border-primary/40 bg-primary/10 text-primary'
                : 'border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted/70'
            }`}
          >
            {p.label}
          </button>
        );
      })}
      <button
        type="button"
        onClick={() => onChange('')}
        disabled={!value}
        className="rounded border border-border bg-background px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-[background-color,color,transform] duration-150 cursor-pointer active:scale-[0.97] disabled:opacity-40 disabled:pointer-events-none"
      >
        Clear
      </button>
    </div>
  );
};

export const TasksModule: React.FC = () => {
  const {
    organization,
    currentUser,
    createIssueModalOpen,
    setCreateIssueModalOpen,
    teams,
    channels,
    spaces,
    tasks,
    projects,
    sprints,
    users,
    taskScope,
    setTaskScope,
    activeProjectId,
    activeProjectScope,
    setActiveProjectScope,
    openEditProjectDialog,
    selectedTaskId,
    setSelectedTaskId,
    tasksFilter,
    setTasksFilter,
    tasksSourceFilter,
    setTasksSourceFilter,
    toggleTask,
    updateTask,
    updateProject,
    addTask,
    reportIssue,
    acceptTriageIssue,
    declineTriageIssue,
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

  const holidayByDate = useMemo(
    () => new Map(organization.calendarSettings.holidays.map((h) => [h.date, h] as const)),
    [organization.calendarSettings.holidays]
  );

  const [projectView, setProjectView] = useState<ProjectViewTab>('board');
  const [myView, setMyView] = useState<MyViewTab>('list');
  const [searchQuery, setSearchQuery] = useState('');
  const [issueTypeFilter, setIssueTypeFilter] = useState<TaskIssueType | 'all'>('all');
  const [priorityFilter, setPriorityFilter] = useState<TaskPriority | 'all'>('all');
  const [assigneeFilter, setAssigneeFilter] = useState<string>('all');
  const [sortBy, setSortBy] = useState<TaskSortOption>('default');

  const [quickTitle, setQuickTitle] = useState('');
  const [collapsedEpics, setCollapsedEpics] = useState<Record<string, boolean>>({});

  // Create Sprint inline form state
  const [createSprintOpen, setCreateSprintOpen] = useState(false);
  const [newSprintName, setNewSprintName] = useState('');
  const [newSprintGoal, setNewSprintGoal] = useState('');

  // Drawer interactive inputs
  const [subtaskInput, setSubtaskInput] = useState('');
  const [commentInput, setCommentInput] = useState('');

  // Create Issue Dialog state. Open state lives in context so AppRail and CommandPalette can open it.
  const [draftType, setDraftType] = useState<TaskIssueType>('story');
  const [draftProjectId, setDraftProjectId] = useState<string>(activeProjectId);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftNotes, setDraftNotes] = useState('');
  const [draftStatus, setDraftStatus] = useState<TaskStatus>('todo');
  const [draftPriority, setDraftPriority] = useState<TaskPriority>('medium');
  const [draftAssigneeId, setDraftAssigneeId] = useState<string>(currentUser.id);
  const [draftSprintId, setDraftSprintId] = useState<string>('__backlog__');
  const [draftEpicId, setDraftEpicId] = useState<string>('__none__');
  const [draftPoints, setDraftPoints] = useState<string>('3');
  const [draftStartDate, setDraftStartDate] = useState(WORKSPACE_TODAY_ISO);
  const [draftDueDate, setDraftDueDate] = useState('2026-12-10');
  const [draftLabels, setDraftLabels] = useState<string[]>(['frontend']);

  // Triage View state
  const [triageProjectFilter, setTriageProjectFilter] = useState<string>('all');
  const [triageDraftProjectId, setTriageDraftProjectId] = useState<string>(
    projects[0]?.id ?? '__none__'
  );
  const [triageDraftAssigneeId, setTriageDraftAssigneeId] = useState<string>(
    projects[0]?.leadId ?? currentUser.id
  );
  const [triageDraftPriority, setTriageDraftPriority] = useState<TaskPriority>('medium');
  const [triageDraftDueDate, setTriageDraftDueDate] = useState<string>('');
  const [triageDecisionNote, setTriageDecisionNote] = useState('');

  // Report Issue Dialog state
  const [reportModalOpen, setReportModalOpen] = useState(false);
  const [reportTitle, setReportTitle] = useState('');
  const [reportType, setReportType] = useState<TaskIssueType>('bug');
  const [reportPriority, setReportPriority] = useState<TaskPriority>('medium');
  const [reportProjectId, setReportProjectId] = useState<string>('__general__');
  const [reportAssigneeId, setReportAssigneeId] = useState<string>('__auto__');
  const [reportDueDate, setReportDueDate] = useState('');
  const [reportEnvironment, setReportEnvironment] = useState('');
  const [reportSteps, setReportSteps] = useState('');

  const isGuest = currentUser.orgRole === 'guest';

  const viewableProjects = useMemo(
    () =>
      projects.filter(
        (p) => p.status !== 'archived' && canViewProject(currentUser, p, teams)
      ),
    [projects, currentUser, teams]
  );

  const guestCollaboratorIds = useMemo(
    () =>
      isGuest
        ? getCollaboratorIdsForGuest(currentUser, channels, projects, spaces, teams)
        : null,
    [isGuest, currentUser, channels, projects, spaces, teams]
  );

  const scopedUsers = useMemo(
    () =>
      guestCollaboratorIds
        ? users.filter((u) => u.id === currentUser.id || guestCollaboratorIds.has(u.id))
        : users,
    [users, currentUser.id, guestCollaboratorIds]
  );

  const scopedProject = useMemo(
    () =>
      activeProjectScope
        ? viewableProjects.find((p) => p.id === activeProjectScope) ?? null
        : null,
    [viewableProjects, activeProjectScope]
  );

  const activeProject = useMemo(
    () => viewableProjects.find((p) => p.id === activeProjectId) ?? viewableProjects[0],
    [viewableProjects, activeProjectId]
  );

  const canManageActiveProject = useMemo(
    () => (activeProject ? canManageProject(currentUser, activeProject, teams) : false),
    [activeProject, currentUser, teams]
  );

  const activeProjectTeam = useMemo(
    () =>
      activeProject?.ownerTeamId
        ? teams.find((t) => t.id === activeProject.ownerTeamId) ?? null
        : null,
    [teams, activeProject]
  );

  const projectOwnerTeamOptions = useMemo<SelectOption[]>(
    () => [
      { value: '__none__', label: 'Cross-functional (No Owner)' },
      ...teams.map((t) => ({ value: t.id, label: `${t.name} (@${t.handle})` })),
    ],
    [teams]
  );

  const resolvedActiveProjectId = activeProject?.id ?? '';

  const projectSprints = useMemo(
    () => sprints.filter((s) => s.projectId === resolvedActiveProjectId),
    [sprints, resolvedActiveProjectId]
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
    () => scopedUsers.map((u) => ({ value: u.id, label: u.name })),
    [scopedUsers]
  );

  const projectOptions = useMemo<SelectOption[]>(
    () => [
      { value: '__none__', label: 'Personal (No project)' },
      ...viewableProjects.map((p) => ({ value: p.id, label: `${p.key} · ${p.name}` })),
    ],
    [viewableProjects]
  );

  const projectOnlyOptions = useMemo<SelectOption[]>(
    () => viewableProjects.map((p) => ({ value: p.id, label: `${p.key} · ${p.name}` })),
    [viewableProjects]
  );

  const reportProjectOptions = useMemo<SelectOption[]>(
    () => [
      { value: '__general__', label: 'General Triage (Auto-route)' },
      ...viewableProjects.map((p) => ({ value: p.id, label: `${p.key} · ${p.name}` })),
    ],
    [viewableProjects]
  );

  const reportAssigneeOptions = useMemo<SelectOption[]>(
    () => [
      { value: '__auto__', label: 'Auto-route to Project Lead' },
      ...scopedUsers.map((u) => ({ value: u.id, label: u.name })),
    ],
    [scopedUsers]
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

  const viewableProjectIds = useMemo(
    () => new Set(viewableProjects.map((p) => p.id)),
    [viewableProjects]
  );

  const allTriageIssues = useMemo(
    () =>
      tasks.filter(
        (t) =>
          t.status === 'triage' &&
          (!t.projectId
            ? !isGuest || t.reporterId === currentUser.id
            : viewableProjectIds.has(t.projectId)) &&
          (!scopedProject || t.projectId === scopedProject.id)
      ),
    [tasks, isGuest, currentUser.id, viewableProjectIds, scopedProject]
  );

  const visibleTriageIssues = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allTriageIssues.filter((t) => {
      if (!scopedProject) {
        if (triageProjectFilter === '__general__' && t.projectId) return false;
        if (
          triageProjectFilter !== 'all' &&
          triageProjectFilter !== '__general__' &&
          t.projectId !== triageProjectFilter
        ) {
          return false;
        }
      }
      if (q) {
        const matchTitle = t.title.toLowerCase().includes(q);
        const matchKey = t.key?.toLowerCase().includes(q) ?? false;
        const matchEnv = t.environment?.toLowerCase().includes(q) ?? false;
        if (!matchTitle && !matchKey && !matchEnv) return false;
      }
      return true;
    });
  }, [allTriageIssues, scopedProject, triageProjectFilter, searchQuery]);

  const selectedTriageIssue = useMemo(
    () =>
      visibleTriageIssues.find((t) => t.id === selectedTaskId) ??
      visibleTriageIssues[0] ??
      null,
    [visibleTriageIssues, selectedTaskId]
  );

  useEffect(() => {
    if (!selectedTriageIssue) return;
    const resolvedProjId =
      selectedTriageIssue.projectId ?? viewableProjects[0]?.id ?? '__none__';
    const resolvedProj = projects.find((p) => p.id === resolvedProjId);
    const resolvedActiveSprint = sprints.find(
      (s) => s.projectId === resolvedProjId && s.status === 'active'
    );
    setTriageDraftProjectId(resolvedProjId);
    setTriageDraftAssigneeId(
      selectedTriageIssue.assigneeId || resolvedProj?.leadId || currentUser.id
    );
    setTriageDraftPriority(selectedTriageIssue.priority);
    setTriageDraftDueDate(selectedTriageIssue.dueDate || resolvedActiveSprint?.endDate || '');
    setTriageDecisionNote('');
  }, [selectedTriageIssue?.id]);

  const reportedByMeIssues = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tasks.filter((t) => {
      if (t.reporterId !== currentUser.id) return false;
      if (scopedProject && t.projectId !== scopedProject.id) return false;
      if (q) {
        const matchTitle = t.title.toLowerCase().includes(q);
        const matchKey = t.key?.toLowerCase().includes(q) ?? false;
        if (!matchTitle && !matchKey) return false;
      }
      return true;
    });
  }, [tasks, currentUser.id, scopedProject, searchQuery]);

  const filteredTasks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tasks.filter((t) => {
      // Un-triaged and declined issues stay out of My Tasks, Sprint Board, Backlog, and Timeline
      if (t.status === 'triage' || t.status === 'declined') return false;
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
        return Boolean(resolvedActiveProjectId && t.projectId === resolvedActiveProjectId);
      }

      // My Tasks shows issues assigned specifically to the active persona
      if (t.assigneeId !== currentUser.id) return false;

      // My Tasks scope respects activeProjectScope when opted in
      if (scopedProject && t.projectId !== scopedProject.id) return false;

      // My Tasks scope excludes Epic parent containers
      if (t.issueType === 'epic') return false;
      if (tasksFilter === 'completed') return t.completed;
      if (t.completed && myView === 'list') return false;
      if (tasksFilter === 'all') return true;
      return getTaskDateBucket(t.dueDate, t.completed, t.status) === tasksFilter;
    });
  }, [
    tasks,
    searchQuery,
    tasksSourceFilter,
    issueTypeFilter,
    priorityFilter,
    assigneeFilter,
    taskScope,
    resolvedActiveProjectId,
    currentUser.id,
    scopedProject,
    tasksFilter,
    myView,
  ]);

  const sortedTasks = useMemo(() => {
    if (sortBy === 'default') return filteredTasks;
    const copy = [...filteredTasks];
    if (sortBy === 'due_date') {
      copy.sort((a, b) => {
        const cmp = compareByDueDate(a, b);
        if (cmp !== 0) return cmp;
        return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      });
      return copy;
    }
    copy.sort((a, b) => {
      const pCmp = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      if (pCmp !== 0) return pCmp;
      return compareByDueDate(a, b);
    });
    return copy;
  }, [filteredTasks, sortBy]);

  // Project scope metrics & slices
  const projectOpenIssuesCount = useMemo(
    () =>
      tasks.filter(
        (t) =>
          resolvedActiveProjectId &&
          t.projectId === resolvedActiveProjectId &&
          t.issueType !== 'epic' &&
          t.status !== 'triage' &&
          t.status !== 'declined' &&
          !t.completed
      ).length,
    [tasks, resolvedActiveProjectId]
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
      (t) =>
        t.sprintId === activeSprint.id &&
        t.issueType !== 'epic' &&
        t.status !== 'triage' &&
        t.status !== 'declined'
    );
    const totalPts = allSprintIssues.reduce((sum, t) => sum + (t.storyPoints ?? 0), 0);
    const donePts = allSprintIssues
      .filter((t) => t.status === 'done' || t.completed)
      .reduce((sum, t) => sum + (t.storyPoints ?? 0), 0);
    const pct = totalPts > 0 ? Math.round((donePts / totalPts) * 100) : 0;
    return { donePts, totalPts, pct };
  }, [tasks, activeSprint]);

  const selectedTask = useMemo(() => {
    if (!selectedTaskId) return null;
    const task = tasks.find((t) => t.id === selectedTaskId);
    if (!task) return null;
    if (task.projectId) {
      const proj = projects.find((p) => p.id === task.projectId);
      return proj && proj.status !== 'archived' && canViewProject(currentUser, proj, teams)
        ? task
        : null;
    }
    if (
      task.assigneeId === currentUser.id ||
      task.reporterId === currentUser.id ||
      (task.status === 'triage' && !isGuest)
    ) {
      return task;
    }
    return null;
  }, [tasks, selectedTaskId, projects, currentUser, teams, isGuest]);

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

  const activeFilterCount = [
    tasksSourceFilter !== 'all',
    issueTypeFilter !== 'all',
    priorityFilter !== 'all',
    assigneeFilter !== 'all',
  ].filter(Boolean).length;

  const hasActiveFilter = activeFilterCount > 0;

  const filterLabelMap: Record<string, string> = {
    today: 'Today',
    upcoming: 'Upcoming',
    overdue: 'Overdue',
    completed: 'Completed',
    all: 'All',
  };

  const openReportIssueDialog = (defaultProjId?: string) => {
    setReportTitle('');
    setReportType('bug');
    setReportPriority('medium');
    setReportProjectId(
      defaultProjId ??
        (taskScope === 'project'
          ? resolvedActiveProjectId || '__general__'
          : scopedProject?.id ?? '__general__')
    );
    setReportAssigneeId('__auto__');
    setReportDueDate('');
    setReportEnvironment('');
    setReportSteps('');
    setReportModalOpen(true);
  };

  const handleReportIssueSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!reportTitle.trim()) return;
    const created = reportIssue({
      title: reportTitle.trim(),
      projectId: reportProjectId === '__general__' ? undefined : reportProjectId,
      issueType: reportType,
      priority: reportPriority,
      dueDate: reportDueDate || undefined,
      environment: reportEnvironment.trim() || undefined,
      stepsToReproduce: reportSteps.trim() || undefined,
      assigneeId: reportAssigneeId === '__auto__' ? undefined : reportAssigneeId,
    });
    setReportModalOpen(false);
    setTriageProjectFilter('all');
    setTaskScope('triage');
    setSelectedTaskId(created.id);
  };

  // Resets the Create Issue draft to its defaults for the current scope.
  const prepareCreateIssueDraft = () => {
    const targetProjId =
      taskScope === 'project'
        ? resolvedActiveProjectId || viewableProjects[0]?.id || '__none__'
        : scopedProject?.id ?? viewableProjects[0]?.id ?? '__none__';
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
    setDraftAssigneeId(currentUser.id);
    setDraftSprintId(projActiveSprint?.id ?? '__backlog__');
    setDraftEpicId(projEpic?.id ?? '__none__');
    setDraftPoints('3');
    setDraftStartDate(WORKSPACE_TODAY_ISO);
    setDraftDueDate(projActiveSprint?.endDate ?? '2026-12-10');
    setDraftLabels(['frontend']);
  };

  const openCreateIssueDialog = () => {
    prepareCreateIssueDraft();
    setCreateIssueModalOpen(true);
  };

  // AppRail and CommandPalette open the dialog by flipping the context flag, so
  // the draft must be prepared whenever the flag turns on.
  const prepareDraftRef = useRef(prepareCreateIssueDraft);
  useEffect(() => { prepareDraftRef.current = prepareCreateIssueDraft; });
  useEffect(() => { if (createIssueModalOpen) prepareDraftRef.current(); }, [createIssueModalOpen]);

  const handleQuickAdd = (e: React.FormEvent) => {
    e.preventDefault();
    const title = quickTitle.trim();
    if (!title) return;

    const targetProj =
      taskScope === 'project' ? activeProject : scopedProject ?? undefined;

    const id = addTask({
      title,
      issueType: 'task',
      priority: 'medium',
      status: 'todo',
      storyPoints: targetProj ? 2 : undefined,
      sprintId: taskScope === 'project' ? activeSprint?.id : undefined,
      projectId: targetProj?.id,
      sourceType: 'personal',
      sourceLabel: targetProj ? targetProj.name : 'Personal To-Do',
    });

    if (taskScope === 'my' && tasksFilter === 'completed') {
      setTasksFilter('today');
    }
    setQuickTitle('');
    setSelectedTaskId(id);
    showToast(
      'Issue created',
      targetProj
        ? `Added to ${targetProj.name}${
            taskScope === 'project' && activeSprint ? ` (${activeSprint.name})` : ''
          }.`
        : 'Added to My Tasks.',
      'success'
    );
  };

  const handleCreateIssueSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const title = draftTitle.trim();
    if (!title) return;
    if (draftStartDate && draftDueDate && draftDueDate < draftStartDate) return;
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
      startDate: draftStartDate,
      dueDate: draftDueDate,
      sourceType: 'personal',
      sourceLabel: proj ? proj.name : 'Personal To-Do',
    });
    setCreateIssueModalOpen(false);
    setSelectedTaskId(newId);
    showToast('Issue created', `${title} added to ${proj ? proj.name : 'My Tasks'}.`, 'success');
  };

  const handleCreateSprintSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!resolvedActiveProjectId) return;
    createSprint(
      resolvedActiveProjectId,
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
    const overdue = isTaskOverdue(task.dueDate, task.completed, task.status);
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
            : overdue
              ? 'border-red-500/30 hover:border-red-500/50'
              : 'border-border hover:border-primary/45'
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <IssueTypeIcon type={task.issueType} />
            {task.key && (
              <span className="text-xs font-mono font-medium text-muted-foreground tracking-tight tabular-nums">
                {task.key}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {task.dueDate && (
              <TaskDueBadge
                dueDate={task.dueDate}
                completed={task.completed}
                status={task.status}
                compact
              />
            )}
            <PriorityIndicator priority={task.priority} />
          </div>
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
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium text-primary [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-primary/10 transition-[opacity,background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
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
              <th className="py-2.5 pl-4 pr-2 min-w-[116px] whitespace-nowrap">Key</th>
              <th className="py-2.5 px-2 w-12 text-center">Type</th>
              <th className="py-2.5 px-3">Title &amp; Epic</th>
              <th className="py-2.5 px-2 w-36">Status</th>
              <th className="py-2.5 px-2 w-24">Priority</th>
              <th className="py-2.5 px-2 w-16 text-right">Pts</th>
              <th className="py-2.5 px-2 w-32">Assignee</th>
              <th className="py-2.5 pl-2 pr-4 w-40 text-right">Due / Source</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/70">
            {items.length === 0 ? (
              <tr>
                <td colSpan={8} className="py-12 text-center text-sm text-muted-foreground">
                  {taskScope === 'my' && scopedProject ? (
                    <div className="inline-flex flex-col items-center gap-2">
                      <span>No tasks in {scopedProject.name} match this view.</span>
                      <button
                        type="button"
                        onClick={() => setActiveProjectScope(null)}
                        className="inline-flex items-center rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer"
                      >
                        Show all projects
                      </button>
                    </div>
                  ) : (
                    'No issues match this view. Create one above or adjust your filters.'
                  )}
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
                    <td className="py-2.5 pl-4 pr-2 align-middle whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <Tooltip content={task.completed ? 'Mark incomplete' : 'Mark complete'}>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleTask(task.id);
                            }}
                            aria-label={task.completed ? 'Mark incomplete' : 'Mark complete'}
                            className={`h-4 w-4 rounded border flex items-center justify-center shrink-0 transition-[background-color,border-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.92] ${
                              task.completed
                                ? 'border-primary bg-primary text-primary-foreground'
                                : 'border-border bg-background hover:border-primary/60'
                            }`}
                          >
                            {task.completed && <Check className="h-3 w-3" />}
                          </button>
                        </Tooltip>
                        <span className="text-xs font-mono text-muted-foreground tabular-nums whitespace-nowrap">
                          {task.key ?? '—'}
                        </span>
                      </div>
                    </td>

                    <td className="py-2.5 px-2 align-middle text-center">
                      <Tooltip content={(task.issueType ?? 'task').toUpperCase()}>
                        <span className="inline-flex items-center justify-center">
                          <IssueTypeIcon type={task.issueType} className="h-4 w-4" />
                        </span>
                      </Tooltip>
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
                      <div className="flex flex-col items-end gap-0.5">
                        <TaskDueBadge
                          dueDate={task.dueDate}
                          completed={task.completed}
                          status={task.status}
                          compact
                        />
                        {task.sourceModule !== 'tasks' && (
                          <div className="text-[11px] text-muted-foreground/75 truncate max-w-[140px]">
                            {task.sourceLabel}
                          </div>
                        )}
                      </div>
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
                  {formatDateRange(sprint.startDate, sprint.endDate)}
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
                    <span className="text-xs font-mono text-muted-foreground tabular-nums shrink-0 w-16">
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
                    {task.dueDate && (
                      <TaskDueBadge
                        dueDate={task.dueDate}
                        completed={task.completed}
                        status={task.status}
                        compact
                      />
                    )}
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
                      options={getSprintSelectOptions(resolvedActiveProjectId)}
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
        (c) =>
          c.projectId === resolvedActiveProjectId &&
          c.epicId === epic.id &&
          c.issueType !== 'epic'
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
  }, [filteredTasks, tasks, resolvedActiveProjectId]);

  const timelineWindow = useMemo(() => {
    const ranges: Array<{ startDate?: string; endDate?: string }> = [];
    for (const s of projectSprints) {
      ranges.push({ startDate: s.startDate, endDate: s.endDate });
    }
    for (const { epic, children } of timelineGroups.groups) {
      ranges.push({ startDate: epic.startDate, endDate: epic.dueDate });
      for (const c of children) {
        ranges.push({ startDate: c.startDate, endDate: c.dueDate });
      }
    }
    for (const c of timelineGroups.unlinked) {
      ranges.push({ startDate: c.startDate, endDate: c.dueDate });
    }
    return computeTimelineWindow(ranges);
  }, [projectSprints, timelineGroups]);

  const timelineMonthSegments = useMemo(() => {
    const segments: Array<{ key: string; label: string; span: number }> = [];
    for (const d of timelineWindow.days) {
      const label = `${d.monthShort} ${d.year}`;
      const last = segments[segments.length - 1];
      if (last && last.label === label) {
        last.span += 1;
      } else {
        segments.push({ key: `${d.year}-${d.monthShort}`, label, span: 1 });
      }
    }
    return segments;
  }, [timelineWindow]);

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
              {teams.length > 0 && canManageActiveProject ? (
                <Tooltip
                  content={
                    activeProjectTeam
                      ? `Owned by ${activeProjectTeam.name} · Cross-functional project`
                      : 'Cross-functional project (no owner team)'
                  }
                >
                  <div className="hidden xl:block shrink-0">
                    <Select
                      size="sm"
                      value={activeProject.ownerTeamId ?? '__none__'}
                      onValueChange={(next) =>
                        updateProject(activeProject.id, {
                          ownerTeamId: next === '__none__' ? undefined : next,
                        })
                      }
                      options={projectOwnerTeamOptions}
                      aria-label="Project owner team"
                      className="w-auto min-w-[132px] max-w-[180px]"
                      renderValue={() => (
                        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground truncate">
                          <Users className="h-3 w-3 shrink-0" />
                          <span className="truncate">
                            {activeProjectTeam ? activeProjectTeam.name : 'Cross-functional'}
                          </span>
                        </span>
                      )}
                    />
                  </div>
                </Tooltip>
              ) : activeProjectTeam && !isGuest ? (
                <span className="hidden xl:inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground shrink-0">
                  <Users className="h-3 w-3 shrink-0" />
                  <span className="truncate">{activeProjectTeam.name}</span>
                </span>
              ) : null}
              {canManageActiveProject && (
                <Tooltip content="Edit project">
                  <button
                    type="button"
                    onClick={() => openEditProjectDialog(activeProject.id)}
                    aria-label={`Edit ${activeProject.name}`}
                    className="h-7 w-7 rounded-md border border-border bg-background text-muted-foreground hover:text-foreground hover:bg-accent inline-flex items-center justify-center transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer shrink-0"
                  >
                    <Settings className="h-3.5 w-3.5" />
                  </button>
                </Tooltip>
              )}
            </>
          ) : taskScope === 'triage' ? (
            <>
              <Inbox className="h-4.5 w-4.5 text-amber-500 shrink-0" />
              <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
                Triage
              </h1>
              <span className="inline-flex items-center rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-xs font-mono tabular-nums text-amber-700 dark:text-amber-300 shrink-0">
                <NumberFlow value={allTriageIssues.length} /> pending
              </span>
            </>
          ) : taskScope === 'reported' ? (
            <>
              <Flag className="h-4.5 w-4.5 text-primary shrink-0" />
              <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
                Reported by Me
              </h1>
              <span className="inline-flex items-center rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
                <NumberFlow value={reportedByMeIssues.length} />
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

        {/* Right: Search -> Sort -> Filter -> View Switcher -> Actions */}
        <div className="flex items-center gap-2 shrink-0">
          <SearchInput
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder="Search key, title..."
            className="hidden sm:block w-44"
          />

          {(currentTabIsList || taskScope === 'my') && (
            <Select
              size="md"
              value={sortBy}
              onValueChange={setSortBy}
              options={SORT_SELECT_OPTIONS}
              aria-label="Sort issues"
              className="w-36"
            />
          )}

          {(taskScope === 'project' || taskScope === 'my') && (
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
                {hasActiveFilter && (
                  <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-primary/15 text-primary text-[11px] font-mono font-semibold tabular-nums">
                    {activeFilterCount}
                  </span>
                )}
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
                            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer ${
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
                            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer ${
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
                            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer ${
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
          )}

          {taskScope === 'project' ? (
            <SegmentedControl<ProjectViewTab>
              size="md"
              value={projectView}
              onValueChange={setProjectView}
              ariaLabel="Project view"
              className="hidden lg:inline-flex"
              options={[
                { value: 'board', label: 'Board', icon: <Kanban className="h-3.5 w-3.5" /> },
                { value: 'backlog', label: 'Backlog', icon: <Layers className="h-3.5 w-3.5" /> },
                { value: 'list', label: 'List', icon: <List className="h-3.5 w-3.5" /> },
                { value: 'timeline', label: 'Timeline', icon: <GitBranch className="h-3.5 w-3.5" /> },
              ]}
            />
          ) : taskScope === 'my' ? (
            <SegmentedControl<MyViewTab>
              size="md"
              value={myView}
              onValueChange={setMyView}
              ariaLabel="My tasks view"
              options={[
                { value: 'list', label: 'List', icon: <List className="h-3.5 w-3.5" /> },
                { value: 'board', label: 'Board', icon: <Kanban className="h-3.5 w-3.5" /> },
              ]}
            />
          ) : null}

          {taskScope === 'project' && resolvedActiveProjectId && (
            <Button
              variant="outline"
              size="md"
              onClick={() => openReportIssueDialog(resolvedActiveProjectId)}
            >
              <Bug className="h-3.5 w-3.5 text-rose-500" />
              <span className="hidden md:inline">Report Issue</span>
            </Button>
          )}

          {taskScope === 'triage' || taskScope === 'reported' ? (
            <Button size="md" onClick={() => openReportIssueDialog()}>
              <Plus className="h-4 w-4" />
              <span>Report Issue</span>
            </Button>
          ) : (
            <Button size="md" onClick={openCreateIssueDialog} className="shrink-0">
              <Plus className="h-4 w-4" />
              <span>New Issue</span>
            </Button>
          )}
        </div>
      </div>

      {/* Triage Project Filter Strip */}
      {taskScope === 'triage' && (
        <div className="px-6 py-2 border-b border-border bg-card/60 flex items-center gap-1.5 overflow-x-auto shrink-0">
          {scopedProject ? (
            <>
              <span className="inline-flex items-center gap-1.5 rounded-md border border-primary/40 bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary shrink-0">
                <span
                  className="h-2 w-2 rounded-full shrink-0"
                  style={{ backgroundColor: scopedProject.color }}
                />
                <span>Scoped to {scopedProject.key}</span>
                <span className="font-mono tabular-nums opacity-80">{allTriageIssues.length}</span>
              </span>
              <button
                type="button"
                onClick={() => setActiveProjectScope(null)}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97] shrink-0"
              >
                Show all projects
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setTriageProjectFilter('all')}
                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-[background-color,border-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97] shrink-0 ${
                  triageProjectFilter === 'all'
                    ? 'border-primary/40 bg-primary/10 text-primary'
                    : 'border-border bg-background text-muted-foreground hover:text-foreground'
                }`}
              >
                <span>All Triage</span>
                <span className="font-mono tabular-nums opacity-80">{allTriageIssues.length}</span>
              </button>
              <button
                type="button"
                onClick={() => setTriageProjectFilter('__general__')}
                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-[background-color,border-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97] shrink-0 ${
                  triageProjectFilter === '__general__'
                    ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                    : 'border-border bg-background text-muted-foreground hover:text-foreground'
                }`}
              >
                <span>General Triage</span>
                <span className="font-mono tabular-nums opacity-80">
                  {allTriageIssues.filter((t) => !t.projectId).length}
                </span>
              </button>
              {viewableProjects.map((proj) => {
                const count = allTriageIssues.filter((t) => t.projectId === proj.id).length;
                return (
                  <button
                    key={proj.id}
                    type="button"
                    onClick={() => setTriageProjectFilter(proj.id)}
                    className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-[background-color,border-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97] shrink-0 ${
                      triageProjectFilter === proj.id
                        ? 'border-primary/40 bg-primary/10 text-primary'
                        : 'border-border bg-background text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <span
                      className="h-2 w-2 rounded-full shrink-0"
                      style={{ backgroundColor: proj.color }}
                    />
                    <span>{proj.key}</span>
                    <span className="font-mono tabular-nums opacity-80">{count}</span>
                  </button>
                );
              })}
            </>
          )}
        </div>
      )}

      {/* Responsive Project View Bar for narrow screens */}
      {taskScope === 'project' && (
        <div className="lg:hidden px-6 py-2 border-b border-border bg-card flex items-center overflow-x-auto shrink-0">
          <SegmentedControl<ProjectViewTab>
            size="sm"
            value={projectView}
            onValueChange={setProjectView}
            ariaLabel="Project view"
            options={[
              { value: 'board', label: 'Board', icon: <Kanban className="h-3.5 w-3.5" /> },
              { value: 'backlog', label: 'Backlog', icon: <Layers className="h-3.5 w-3.5" /> },
              { value: 'list', label: 'List', icon: <List className="h-3.5 w-3.5" /> },
              { value: 'timeline', label: 'Timeline', icon: <GitBranch className="h-3.5 w-3.5" /> },
            ]}
          />
        </div>
      )}

      {/* Main Content + Right-Side Issue Drawer */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {taskScope === 'triage' ? (
          <div className="flex-1 flex min-h-0 overflow-hidden">
            {/* Left Queue Pane */}
            <div className="w-[380px] max-w-[44%] shrink-0 border-r border-border bg-card/40 overflow-y-auto pb-24 divide-y divide-border/70">
              {visibleTriageIssues.length === 0 ? (
                <div className="py-14 px-6 text-center space-y-2.5">
                  <CheckCircle2 className="h-8 w-8 text-emerald-500/80 mx-auto" />
                  <p className="text-sm font-semibold text-foreground">
                    {scopedProject
                      ? `No triage issues in ${scopedProject.name}`
                      : 'Triage queue is clear'}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {scopedProject
                      ? 'Switch back to all projects or report a new issue for this project.'
                      : 'No incoming issues match this filter. Report a new issue or bug anytime.'}
                  </p>
                  <div className="flex items-center justify-center gap-2 pt-1">
                    {scopedProject && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setActiveProjectScope(null)}
                      >
                        <span>Show all projects</span>
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => openReportIssueDialog()}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>Report Issue</span>
                    </Button>
                  </div>
                </div>
              ) : (
                visibleTriageIssues.map((issue) => {
                  const reporter = getUserById(issue.reporterId ?? currentUser.id);
                  const targetProject = issue.projectId
                    ? projects.find((p) => p.id === issue.projectId)
                    : undefined;
                  const isSelected = selectedTriageIssue?.id === issue.id;
                  return (
                    <button
                      key={issue.id}
                      type="button"
                      onClick={() => setSelectedTaskId(issue.id)}
                      className={`w-full text-left px-4 py-3.5 space-y-2 transition-[background-color,border-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.99] cursor-pointer border-l-2 ${
                        isSelected
                          ? 'bg-primary/[0.06] border-l-primary'
                          : 'border-l-transparent hover:bg-muted/40'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <IssueTypeIcon type={issue.issueType} />
                          <span className="text-xs font-mono font-semibold text-muted-foreground tabular-nums">
                            {issue.key ?? 'TRI'}
                          </span>
                          <PriorityIndicator priority={issue.priority} />
                          {targetProject ? (
                            <span className="inline-flex items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 text-[11px] font-medium text-foreground">
                              <span
                                className="h-1.5 w-1.5 rounded-full"
                                style={{ backgroundColor: targetProject.color }}
                              />
                              {targetProject.key}
                            </span>
                          ) : (
                            <span className="inline-flex items-center rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                              General Triage
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {issue.dueDate && (
                            <TaskDueBadge
                              dueDate={issue.dueDate}
                              completed={issue.completed}
                              status={issue.status}
                              compact
                            />
                          )}
                          <span className="text-[11px] font-mono text-muted-foreground tabular-nums">
                            {issue.reportedAt ||
                              (issue.dueDate ? formatTaskDueDate(issue.dueDate) : 'Just now')}
                          </span>
                        </div>
                      </div>

                      <p className="text-sm font-medium text-foreground leading-snug line-clamp-2">
                        {issue.title}
                      </p>

                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <UserAvatar user={reporter} size="xs" />
                          <span className="text-xs text-muted-foreground truncate">
                            {reporter.name}
                          </span>
                        </div>
                        <span className="rounded bg-muted/70 px-1.5 py-0.5 text-[11px] text-muted-foreground truncate max-w-[140px]">
                          {issue.sourceLabel}
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {/* Right Review & Decision Pane */}
            <div className="flex-1 min-w-0 overflow-y-auto px-6 py-5 pb-24">
              {!selectedTriageIssue ? (
                <div className="h-full flex flex-col items-center justify-center text-center text-muted-foreground">
                  <Inbox className="h-9 w-9 mb-2.5 opacity-35" />
                  <p className="text-sm font-medium text-foreground">Select a triage issue</p>
                  <p className="text-xs mt-1">
                    Review steps to reproduce, assign a project &amp; owner, or decline duplicates.
                  </p>
                </div>
              ) : (
                (() => {
                  const reporter = getUserById(selectedTriageIssue.reporterId ?? currentUser.id);
                  const targetProject = selectedTriageIssue.projectId
                    ? projects.find((p) => p.id === selectedTriageIssue.projectId)
                    : undefined;
                  const targetLead = targetProject ? getUserById(targetProject.leadId) : undefined;
                  const canTriage = canTriageProject(currentUser, targetProject, teams);
                  const draftProjActiveSprint = sprints.find(
                    (s) => s.projectId === triageDraftProjectId && s.status === 'active'
                  );
                  const draftProjHasActiveSprint = Boolean(draftProjActiveSprint);

                  return (
                    <div className="max-w-3xl space-y-5">
                      {/* Issue Header */}
                      <div className="space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-foreground capitalize">
                              <IssueTypeIcon type={selectedTriageIssue.issueType} />
                              <span>{selectedTriageIssue.issueType ?? 'bug'}</span>
                            </span>
                            <span className="text-xs font-mono font-semibold text-muted-foreground tabular-nums">
                              {selectedTriageIssue.key ?? 'TRI'}
                            </span>
                            <span
                              className={`inline-flex items-center rounded border px-2 py-0.5 text-[11px] font-medium ${STATUS_BADGE_STYLES.triage}`}
                            >
                              In Triage
                            </span>
                            {targetLead ? (
                              <span className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 text-[11px] text-muted-foreground">
                                <Clock className="h-3 w-3 text-amber-500" />
                                Waiting for {targetLead.name}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                                General Triage · Needs Project
                              </span>
                            )}
                          </div>

                          {selectedTriageIssue.sourceModule !== 'tasks' && (
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 px-2.5 text-xs text-primary"
                              onClick={() =>
                                navigateToEntity(
                                  selectedTriageIssue.sourceModule,
                                  selectedTriageIssue.sourceEntityId
                                )
                              }
                            >
                              <span className="truncate">
                                Open in {selectedTriageIssue.sourceLabel}
                              </span>
                              <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
                            </Button>
                          )}
                        </div>

                        <h2 className="text-lg font-semibold tracking-[-0.02em] text-foreground leading-snug">
                          {selectedTriageIssue.title}
                        </h2>

                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <UserAvatar user={reporter} size="xs" />
                          <span>
                            Reported by <strong className="font-medium text-foreground">{reporter.name}</strong>
                          </span>
                          <span>·</span>
                          <span>via {selectedTriageIssue.sourceLabel}</span>
                          <span>·</span>
                          <span className="font-mono tabular-nums">
                            {selectedTriageIssue.reportedAt || 'Dec 1'}
                          </span>
                          {selectedTriageIssue.dueDate && (
                            <>
                              <span>·</span>
                              <TaskDueBadge
                                dueDate={selectedTriageIssue.dueDate}
                                completed={selectedTriageIssue.completed}
                                status={selectedTriageIssue.status}
                                compact
                              />
                            </>
                          )}
                        </div>
                      </div>

                      {/* Bug / Issue Details */}
                      {(selectedTriageIssue.environment ||
                        selectedTriageIssue.stepsToReproduce ||
                        selectedTriageIssue.notes) && (
                        <div className="rounded-lg border border-border bg-card p-4 space-y-3.5">
                          {selectedTriageIssue.environment && (
                            <div className="space-y-1">
                              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground block">
                                Environment
                              </span>
                              <span className="inline-flex items-center rounded border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono text-foreground">
                                {selectedTriageIssue.environment}
                              </span>
                            </div>
                          )}

                          {selectedTriageIssue.stepsToReproduce && (
                            <div className="space-y-1">
                              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground block">
                                Steps to Reproduce
                              </span>
                              <p className="text-sm text-foreground/90 whitespace-pre-wrap leading-relaxed">
                                {selectedTriageIssue.stepsToReproduce}
                              </p>
                            </div>
                          )}

                          {selectedTriageIssue.notes && (
                            <div className="space-y-1">
                              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground block">
                                Context &amp; Notes
                              </span>
                              <p className="text-sm text-foreground/90 whitespace-pre-wrap leading-relaxed">
                                {selectedTriageIssue.notes}
                              </p>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Triage Decision Card */}
                      <div className="rounded-lg border border-border bg-card p-4 space-y-4">
                        <div className="flex items-center justify-between gap-2">
                          <div>
                            <h3 className="text-sm font-semibold text-foreground">
                              Triage Decision
                            </h3>
                            <p className="text-xs text-muted-foreground">
                              Assign a project, owner, priority, and due date to accept into delivery — or decline.
                            </p>
                          </div>
                          {!canTriage && (
                            <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground shrink-0">
                              <Lock className="h-3 w-3" />
                              Read-only
                            </span>
                          )}
                        </div>

                        {!canTriage && (
                          <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300 flex items-center gap-2">
                            <Lock className="h-3.5 w-3.5 shrink-0" />
                            <span>
                              Only Org Admins, the Project Lead
                              {targetLead ? ` (${targetLead.name})` : ''}, or the Owner Team Lead can accept or decline this issue. You can still report issues or view Reported by Me.
                            </span>
                          </div>
                        )}

                        <div className={!canTriage ? 'opacity-60 pointer-events-none space-y-4' : 'space-y-4'}>
                          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                            <div className="space-y-1.5">
                              <span className="text-xs font-medium text-muted-foreground block">
                                Project
                              </span>
                              <Select
                                value={triageDraftProjectId}
                                onValueChange={(nextProjId) => {
                                  setTriageDraftProjectId(nextProjId);
                                  const nextProj = projects.find((p) => p.id === nextProjId);
                                  if (nextProj?.leadId) {
                                    setTriageDraftAssigneeId(nextProj.leadId);
                                  }
                                }}
                                options={projectOnlyOptions}
                                aria-label="Target project"
                                className="w-full"
                              />
                            </div>

                            <div className="space-y-1.5">
                              <span className="text-xs font-medium text-muted-foreground block">
                                Assignee
                              </span>
                              <Select
                                value={triageDraftAssigneeId}
                                onValueChange={setTriageDraftAssigneeId}
                                options={assigneeOptions}
                                aria-label="Assignee"
                                className="w-full"
                              />
                            </div>

                            <div className="space-y-1.5">
                              <span className="text-xs font-medium text-muted-foreground block">
                                Priority
                              </span>
                              <Select
                                value={triageDraftPriority}
                                onValueChange={setTriageDraftPriority}
                                options={PRIORITY_SELECT_OPTIONS}
                                aria-label="Priority"
                                className="w-full"
                              />
                            </div>

                            <div className="space-y-1.5 block">
                              <span className="text-xs font-medium text-muted-foreground inline-flex items-center gap-1">
                                <Calendar className="h-3.5 w-3.5" /> Due Date
                              </span>
                              <DatePicker
                                className="w-full"
                                value={triageDraftDueDate}
                                onValueChange={setTriageDraftDueDate}
                                disabled={!canTriage}
                                clearable
                                weekStartsOn={organization.calendarSettings.weekStartsOn}
                                workingDays={organization.calendarSettings.workingDays}
                                holidayByDate={holidayByDate}
                                aria-label="Triage due date"
                              />
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs text-muted-foreground">Quick deadline:</span>
                            <DueDatePresetPills
                              value={triageDraftDueDate}
                              onChange={setTriageDraftDueDate}
                              sprintEndDate={draftProjActiveSprint?.endDate}
                            />
                          </div>

                          <input
                            type="text"
                            disabled={!canTriage}
                            value={triageDecisionNote}
                            onChange={(e) => setTriageDecisionNote(e.target.value)}
                            placeholder="Optional note or duplicate ref (e.g. Duplicate of WEB-102)..."
                            className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                          />

                          <div className="pt-2 border-t border-border flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={!canTriage}
                                onClick={() =>
                                  declineTriageIssue(
                                    selectedTriageIssue.id,
                                    'declined',
                                    triageDecisionNote.trim() || undefined
                                  )
                                }
                                className="text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 hover:text-rose-700"
                              >
                                <XCircle className="h-3.5 w-3.5" />
                                <span>Decline</span>
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={!canTriage}
                                onClick={() =>
                                  declineTriageIssue(
                                    selectedTriageIssue.id,
                                    'duplicate',
                                    triageDecisionNote.trim() || undefined
                                  )
                                }
                                className="text-muted-foreground hover:text-foreground"
                              >
                                <Copy className="h-3.5 w-3.5" />
                                <span>Duplicate</span>
                              </Button>
                            </div>

                            <div className="flex items-center gap-2">
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={!canTriage}
                                onClick={() =>
                                  acceptTriageIssue(selectedTriageIssue.id, {
                                    destination: 'backlog',
                                    projectId: triageDraftProjectId,
                                    assigneeId: triageDraftAssigneeId,
                                    priority: triageDraftPriority,
                                    dueDate: triageDraftDueDate,
                                  })
                                }
                              >
                                <Layers className="h-3.5 w-3.5" />
                                <span>Accept to Backlog</span>
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                disabled={!canTriage || !draftProjHasActiveSprint}
                                onClick={() =>
                                  acceptTriageIssue(selectedTriageIssue.id, {
                                    destination: 'sprint',
                                    projectId: triageDraftProjectId,
                                    assigneeId: triageDraftAssigneeId,
                                    priority: triageDraftPriority,
                                    dueDate: triageDraftDueDate,
                                  })
                                }
                              >
                                <CheckCircle2 className="h-3.5 w-3.5" />
                                <span>Add to Active Sprint</span>
                              </Button>
                            </div>
                          </div>
                        </div>
                      </div>

                      {/* Activity Log */}
                      {(selectedTriageIssue.activityLog?.length ?? 0) > 0 && (
                        <div className="space-y-2">
                          <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground block">
                            Activity
                          </span>
                          <div className="rounded-lg border border-border bg-card divide-y divide-border/70">
                            {(selectedTriageIssue.activityLog ?? []).map((entry) => {
                              const actor = getUserById(entry.actorId);
                              return (
                                <div
                                  key={entry.id}
                                  className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs"
                                >
                                  <div className="flex items-center gap-2 min-w-0">
                                    <UserAvatar user={actor} size="xs" />
                                    <span className="text-foreground/90 truncate">{entry.text}</span>
                                  </div>
                                  <span className="font-mono text-muted-foreground shrink-0">
                                    {entry.timestamp}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="flex-1 overflow-y-auto px-6 py-4 pb-24 space-y-4">
              {/* REPORTED BY ME VIEW */}
              {taskScope === 'reported' && (
                <div className="rounded-lg border border-border bg-card overflow-hidden">
                  {reportedByMeIssues.length === 0 ? (
                    <div className="py-14 px-6 text-center space-y-2.5">
                      <Flag className="h-8 w-8 text-muted-foreground/45 mx-auto" />
                      <p className="text-sm font-semibold text-foreground">
                        {scopedProject
                          ? `No issues reported by you in ${scopedProject.name}`
                          : 'No issues reported by you yet'}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {scopedProject
                          ? 'Switch back to all projects or report a new issue for this project.'
                          : 'Report a bug or issue to track its triage decision and progress here.'}
                      </p>
                      <div className="flex items-center justify-center gap-2 pt-1">
                        {scopedProject && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setActiveProjectScope(null)}
                          >
                            <span>Show all projects</span>
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => openReportIssueDialog()}
                        >
                          <Plus className="h-3.5 w-3.5" />
                          <span>Report Issue</span>
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <div className="divide-y divide-border/80 min-w-[820px]">
                        <div className="grid grid-cols-[96px_1fr_145px_265px_90px_130px] gap-3 px-4 py-2.5 bg-muted/40 text-xs font-medium text-muted-foreground">
                          <span>Key</span>
                          <span>Issue</span>
                          <span>Project</span>
                          <span>Status &amp; Provenance</span>
                          <span>Priority</span>
                          <span className="text-right">Due / Reported</span>
                        </div>
                        {reportedByMeIssues.map((task) => {
                          const project = task.projectId
                            ? projects.find((p) => p.id === task.projectId)
                            : undefined;
                          const lead = project ? getUserById(project.leadId) : undefined;
                          const triager = task.triagedById ? getUserById(task.triagedById) : undefined;
                          const assignee = task.assigneeId ? getUserById(task.assigneeId) : undefined;
                          const isSelected = selectedTaskId === task.id;

                          let provenanceText = '';
                          if (task.status === 'triage') {
                            provenanceText = lead ? `Waiting for ${lead.name}` : 'General Triage';
                          } else if (task.status === 'declined') {
                            const decisionLabel =
                              task.triageDecision === 'duplicate' ? 'Duplicate' : 'Declined';
                            provenanceText = triager
                              ? `${decisionLabel} by ${triager.name}`
                              : decisionLabel;
                          } else if (triager && assignee) {
                            provenanceText = `Accepted by ${triager.name} → ${assignee.name}`;
                          } else if (assignee) {
                            provenanceText = `Assigned to ${assignee.name}`;
                          }

                          return (
                            <div
                              key={task.id}
                              onClick={() => setSelectedTaskId(task.id)}
                              className={`grid grid-cols-[96px_1fr_145px_265px_90px_130px] gap-3 px-4 py-3 items-center cursor-pointer transition-colors ${
                                isSelected ? 'bg-primary/[0.06]' : 'hover:bg-muted/35'
                              }`}
                            >
                              <div className="flex items-center gap-1.5 min-w-0">
                                <IssueTypeIcon type={task.issueType} />
                                <span className="text-xs font-mono text-muted-foreground tabular-nums truncate">
                                  {task.key ?? '—'}
                                </span>
                              </div>

                              <div className="min-w-0">
                                <p
                                  className={`text-sm font-medium truncate ${
                                    task.completed && task.status === 'done'
                                      ? 'line-through text-muted-foreground'
                                      : 'text-foreground'
                                  }`}
                                >
                                  {task.title}
                                </p>
                                <p className="text-[11px] text-muted-foreground truncate">
                                  via {task.sourceLabel}
                                </p>
                              </div>

                              <div className="min-w-0">
                                {project ? (
                                  <span className="inline-flex items-center gap-1.5 rounded border border-border bg-background px-2 py-0.5 text-xs font-medium text-foreground max-w-full">
                                    <span
                                      className="h-2 w-2 rounded-full shrink-0"
                                      style={{ backgroundColor: project.color }}
                                    />
                                    <span className="truncate">{project.name}</span>
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center rounded border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">
                                    General Triage
                                  </span>
                                )}
                              </div>

                              <div className="flex items-center gap-2 min-w-0">
                                <span
                                  className={`inline-flex items-center rounded border px-2 py-0.5 text-[11px] font-medium shrink-0 ${STATUS_BADGE_STYLES[task.status]}`}
                                >
                                  {task.status === 'declined' && task.triageDecision === 'duplicate'
                                    ? 'Duplicate'
                                    : STATUS_LABELS[task.status]}
                                </span>
                                {provenanceText && (
                                  <span className="text-xs text-muted-foreground truncate">
                                    {provenanceText}
                                  </span>
                                )}
                              </div>

                              <div>
                                <PriorityIndicator priority={task.priority} showLabel />
                              </div>

                              <div className="flex flex-col items-end gap-0.5 text-right">
                                {task.dueDate && (
                                  <TaskDueBadge
                                    dueDate={task.dueDate}
                                    completed={task.completed}
                                    status={task.status}
                                    compact
                                  />
                                )}
                                <span className="text-[11px] font-mono text-muted-foreground tabular-nums truncate">
                                  {task.reportedAt ??
                                    (task.dueDate ? formatTaskDueDate(task.dueDate) : '—')}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}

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
                        {formatDateRange(activeSprint.startDate, activeSprint.endDate)}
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
                const colTasks = sortedTasks.filter((t) =>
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
                      : taskScope === 'my' && scopedProject
                        ? `Quick-add a task to ${scopedProject.name}...`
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

              {renderDenseListTable(sortedTasks)}
            </>
          )}

          {/* PROJECT TIMELINE (ROADMAP) VIEW */}
          {taskScope === 'project' && projectView === 'timeline' && (
            <div className="rounded-lg border border-border bg-card overflow-x-auto">
              <div style={{ minWidth: `${Math.max(880, 280 + timelineWindow.totalDays * 28)}px` }}>
                {/* Timeline Month + Day Ticks Header */}
                <div className="grid grid-cols-[280px_1fr] border-b border-border bg-muted/40">
                  <div className="px-4 py-2.5 flex items-center justify-between text-xs font-semibold text-muted-foreground border-r border-border">
                    <span>Epics &amp; Issues</span>
                    <span className="font-mono text-[11px] font-normal tabular-nums">
                      {formatDateRange(timelineWindow.startIso, timelineWindow.endIso)}
                    </span>
                  </div>
                  <div className="min-w-0">
                    <div className="flex border-b border-border/70">
                      {timelineMonthSegments.map((seg, idx) => (
                        <div
                          key={seg.key}
                          style={{ width: `${(seg.span / timelineWindow.totalDays) * 100}%` }}
                          className={`px-2.5 py-1 text-[11px] font-semibold text-foreground/85 truncate ${
                            idx > 0 ? 'border-l border-border' : ''
                          }`}
                        >
                          {seg.label}
                        </div>
                      ))}
                    </div>
                    <div className="flex">
                      {timelineWindow.days.map((d, idx) => (
                        <div
                          key={d.iso}
                          style={{ width: `${100 / timelineWindow.totalDays}%` }}
                          className={`py-1 text-center text-[10px] font-mono tabular-nums ${
                            idx > 0
                              ? d.isFirstOfMonth
                                ? 'border-l border-border'
                                : 'border-l border-border/40'
                              : ''
                          } ${
                            d.isToday
                              ? 'bg-primary/15 text-primary font-bold'
                              : d.isWeekend
                                ? 'bg-muted/50 text-muted-foreground/70'
                                : 'text-muted-foreground'
                          }`}
                          title={d.iso}
                        >
                          {d.dayNum}
                        </div>
                      ))}
                    </div>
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
                      const epicMetrics = timelineWindow.getBarMetrics(epic.startDate, epic.dueDate);
                      return (
                        <React.Fragment key={epic.id}>
                          {/* Epic Row */}
                          <div
                            onClick={() => setSelectedTaskId(epic.id)}
                            className={`grid grid-cols-[280px_1fr] items-center cursor-pointer transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                              selectedTaskId === epic.id ? 'bg-primary/[0.06]' : 'bg-muted/20 hover:bg-muted/40'
                            }`}
                          >
                            <div className="px-3 py-3 border-r border-border flex items-center justify-between gap-2 min-w-0">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <Tooltip content={isCollapsed ? 'Expand epic' : 'Collapse epic'} side="top">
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
                                    className="h-5 w-5 rounded hover:bg-accent inline-flex items-center justify-center text-muted-foreground cursor-pointer shrink-0 transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95]"
                                  >
                                    {isCollapsed ? (
                                      <ChevronRight className="h-3.5 w-3.5" />
                                    ) : (
                                      <ChevronDown className="h-3.5 w-3.5" />
                                    )}
                                  </button>
                                </Tooltip>
                                <IssueTypeIcon type="epic" />
                                <span className="text-xs font-mono text-muted-foreground tabular-nums shrink-0">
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

                            <div className="relative h-11 flex items-center">
                              {timelineWindow.days.map((d, idx) => (
                                <div
                                  key={d.iso}
                                  style={{ width: `${100 / timelineWindow.totalDays}%` }}
                                  className={`h-full ${
                                    idx > 0
                                      ? d.isFirstOfMonth
                                        ? 'border-l border-border/80'
                                        : 'border-l border-border/30'
                                      : ''
                                  } ${d.isWeekend ? 'bg-muted/25' : ''}`}
                                />
                              ))}
                              {timelineWindow.todayPercent !== null && (
                                <div
                                  style={{ left: `${timelineWindow.todayPercent}%` }}
                                  className="absolute inset-y-0 w-px bg-primary/60 pointer-events-none z-10"
                                />
                              )}
                              {epicMetrics && !epicMetrics.isMilestone && (
                                <div
                                  style={{
                                    left: `${epicMetrics.leftPercent}%`,
                                    width: `${epicMetrics.widthPercent}%`,
                                  }}
                                  className="absolute z-20 h-6 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 flex items-center justify-between gap-2 overflow-hidden"
                                >
                                  <span className="text-xs font-medium text-amber-800 dark:text-amber-200 truncate">
                                    {epic.title}
                                  </span>
                                  <span className="text-[11px] font-mono text-amber-700 dark:text-amber-300 tabular-nums shrink-0">
                                    {totalCount} issues
                                  </span>
                                </div>
                              )}
                              {epicMetrics && epicMetrics.isMilestone && (
                                <div
                                  style={{ left: `${epicMetrics.leftPercent}%` }}
                                  className="absolute z-20 -translate-x-1/2 flex items-center gap-1.5"
                                >
                                  <span className="h-3.5 w-3.5 rotate-45 rounded-[2px] border border-amber-500 bg-amber-500/30 shrink-0" />
                                  <span className="text-xs font-medium text-amber-700 dark:text-amber-300 whitespace-nowrap">
                                    {epic.title}
                                  </span>
                                </div>
                              )}
                            </div>
                          </div>

                          {/* Child Issues */}
                          {!isCollapsed &&
                            children.map((child) => {
                              const childMetrics = timelineWindow.getBarMetrics(
                                child.startDate,
                                child.dueDate
                              );
                              const overdue = isTaskOverdue(
                                child.dueDate,
                                child.completed,
                                child.status
                              );
                              const barStyle = overdue
                                ? 'border-red-500/45 bg-red-500/15 text-red-700 dark:text-red-300'
                                : child.status === 'done'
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
                                  className={`grid grid-cols-[280px_1fr] items-center cursor-pointer transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                                    selectedTaskId === child.id
                                      ? 'bg-primary/[0.06]'
                                      : 'hover:bg-muted/30'
                                  }`}
                                >
                                  <div className="pl-9 pr-3 py-2.5 border-r border-border flex items-center gap-2 min-w-0">
                                    <IssueTypeIcon type={child.issueType} />
                                    <span className="text-xs font-mono text-muted-foreground tabular-nums shrink-0">
                                      {child.key}
                                    </span>
                                    <span className="text-sm text-foreground truncate">
                                      {child.title}
                                    </span>
                                  </div>

                                  <div className="relative h-10 flex items-center">
                                    {timelineWindow.days.map((d, idx) => (
                                      <div
                                        key={d.iso}
                                        style={{ width: `${100 / timelineWindow.totalDays}%` }}
                                        className={`h-full ${
                                          idx > 0
                                            ? d.isFirstOfMonth
                                              ? 'border-l border-border/80'
                                              : 'border-l border-border/30'
                                            : ''
                                        } ${d.isWeekend ? 'bg-muted/20' : ''}`}
                                      />
                                    ))}
                                    {timelineWindow.todayPercent !== null && (
                                      <div
                                        style={{ left: `${timelineWindow.todayPercent}%` }}
                                        className="absolute inset-y-0 w-px bg-primary/60 pointer-events-none z-10"
                                      />
                                    )}
                                    {childMetrics && !childMetrics.isMilestone && (
                                      <div
                                        style={{
                                          left: `${childMetrics.leftPercent}%`,
                                          width: `${childMetrics.widthPercent}%`,
                                        }}
                                        className={`absolute z-20 h-5 rounded border px-2 flex items-center gap-1.5 overflow-hidden ${barStyle}`}
                                        title={`${child.key}: ${formatDateRange(child.startDate, child.dueDate)}`}
                                      >
                                        <span className="text-[11px] font-medium truncate tabular-nums">
                                          {child.key} · {STATUS_LABELS[child.status]}
                                        </span>
                                      </div>
                                    )}
                                    {childMetrics && childMetrics.isMilestone && (
                                      <div
                                        style={{ left: `${childMetrics.leftPercent}%` }}
                                        className="absolute z-20 -translate-x-1/2 flex items-center gap-1.5"
                                        title={`Milestone ${child.key}: ${formatTaskDueDate(child.dueDate)}`}
                                      >
                                        <span
                                          className={`h-3 w-3 rotate-45 rounded-[2px] border shrink-0 ${
                                            overdue
                                              ? 'border-red-500 bg-red-500/30'
                                              : 'border-primary bg-primary/30'
                                          }`}
                                        />
                                        <span className="text-[11px] font-medium text-foreground whitespace-nowrap rounded bg-background/90 px-1 border border-border/70 tabular-nums">
                                          {child.key} · {formatTaskDueDate(child.dueDate)}
                                        </span>
                                      </div>
                                    )}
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
                          <div className="relative flex">
                            {timelineWindow.todayPercent !== null && (
                              <div
                                style={{ left: `${timelineWindow.todayPercent}%` }}
                                className="absolute inset-y-0 w-px bg-primary/60 pointer-events-none"
                              />
                            )}
                          </div>
                        </div>
                        {timelineGroups.unlinked.map((child) => {
                          const childMetrics = timelineWindow.getBarMetrics(
                            child.startDate,
                            child.dueDate
                          );
                          const overdue = isTaskOverdue(
                            child.dueDate,
                            child.completed,
                            child.status
                          );
                          const barStyle = overdue
                            ? 'border-red-500/45 bg-red-500/15 text-red-700 dark:text-red-300'
                            : 'border-border bg-muted/70 text-foreground';
                          return (
                            <div
                              key={child.id}
                              onClick={() => setSelectedTaskId(child.id)}
                              className="grid grid-cols-[280px_1fr] items-center cursor-pointer transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-muted/30"
                            >
                              <div className="pl-6 pr-3 py-2.5 border-r border-border flex items-center gap-2 min-w-0">
                                <IssueTypeIcon type={child.issueType} />
                                <span className="text-xs font-mono text-muted-foreground tabular-nums shrink-0">
                                  {child.key}
                                </span>
                                <span className="text-sm text-foreground truncate">{child.title}</span>
                              </div>
                              <div className="relative h-10 flex items-center">
                                {timelineWindow.days.map((d, idx) => (
                                  <div
                                    key={d.iso}
                                    style={{ width: `${100 / timelineWindow.totalDays}%` }}
                                    className={`h-full ${
                                      idx > 0
                                        ? d.isFirstOfMonth
                                          ? 'border-l border-border/80'
                                          : 'border-l border-border/30'
                                        : ''
                                    } ${d.isWeekend ? 'bg-muted/20' : ''}`}
                                  />
                                ))}
                                {timelineWindow.todayPercent !== null && (
                                  <div
                                    style={{ left: `${timelineWindow.todayPercent}%` }}
                                    className="absolute inset-y-0 w-px bg-primary/60 pointer-events-none z-10"
                                  />
                                )}
                                {childMetrics && !childMetrics.isMilestone && (
                                  <div
                                    style={{
                                      left: `${childMetrics.leftPercent}%`,
                                      width: `${childMetrics.widthPercent}%`,
                                    }}
                                    className={`absolute z-20 h-5 rounded border px-2 flex items-center overflow-hidden ${barStyle}`}
                                    title={`${child.key}: ${formatDateRange(child.startDate, child.dueDate)}`}
                                  >
                                    <span className="text-[11px] font-medium truncate">
                                      {child.key}
                                    </span>
                                  </div>
                                )}
                                {childMetrics && childMetrics.isMilestone && (
                                  <div
                                    style={{ left: `${childMetrics.leftPercent}%` }}
                                    className="absolute z-20 -translate-x-1/2 flex items-center gap-1.5"
                                    title={`Milestone ${child.key}: ${formatTaskDueDate(child.dueDate)}`}
                                  >
                                    <span
                                      className={`h-3 w-3 rotate-45 rounded-[2px] border shrink-0 ${
                                        overdue
                                          ? 'border-red-500 bg-red-500/30'
                                          : 'border-primary bg-primary/30'
                                      }`}
                                    />
                                    <span className="text-[11px] font-medium text-foreground whitespace-nowrap rounded bg-background/90 px-1 border border-border/70">
                                      {child.key} · {formatTaskDueDate(child.dueDate)}
                                    </span>
                                  </div>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </>
                    )}
                  </div>
                )}
              </div>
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
                  <span className="text-xs font-mono font-semibold text-muted-foreground tabular-nums">
                    {selectedTask.key}
                  </span>
                )}
              </div>
              <Tooltip content="Close details" side="left">
                <button
                  type="button"
                  onClick={() => setSelectedTaskId(null)}
                  aria-label="Close issue details"
                  className="h-8 w-8 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                >
                  <X className="h-4 w-4" />
                </button>
              </Tooltip>
            </div>

            {/* Editable Title */}
            <div>
              <input
                type="text"
                value={selectedTask.title}
                onChange={(e) => updateTask(selectedTask.id, { title: e.target.value })}
                className="w-full rounded-md border border-transparent hover:border-border focus:border-primary bg-transparent px-2 py-1.5 -mx-2 text-base font-semibold text-foreground focus:outline-none transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]"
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
                    className="inline-flex items-center gap-1.5 rounded-md border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-500/15 transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer"
                  >
                    <AlertOctagon className="h-3.5 w-3.5" />
                    <span className="tabular-nums">Blocked by {selectedTask.blockedByKey}</span>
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

            {/* Reporter & Triage Provenance */}
            {(selectedTask.reporterId || selectedTask.triagedById) && (
              <div className="rounded-md border border-border/80 bg-muted/30 px-3 py-2.5 space-y-1.5 text-xs">
                {selectedTask.reporterId && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">Reported by</span>
                    <div className="flex items-center gap-1.5 min-w-0">
                      <UserAvatar user={getUserById(selectedTask.reporterId)} size="xs" />
                      <span className="font-medium text-foreground truncate">
                        {getUserById(selectedTask.reporterId).name}
                      </span>
                      {selectedTask.reportedAt && (
                        <span className="font-mono text-[11px] text-muted-foreground tabular-nums shrink-0">
                          · {selectedTask.reportedAt}
                        </span>
                      )}
                    </div>
                  </div>
                )}
                {selectedTask.triagedById && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">
                      {selectedTask.triageDecision === 'declined'
                        ? 'Declined by'
                        : selectedTask.triageDecision === 'duplicate'
                          ? 'Marked duplicate by'
                          : 'Accepted by'}
                    </span>
                    <div className="flex items-center gap-1.5 min-w-0">
                      <UserAvatar user={getUserById(selectedTask.triagedById)} size="xs" />
                      <span className="font-medium text-foreground truncate">
                        {getUserById(selectedTask.triagedById).name}
                      </span>
                      {selectedTask.triagedAt && (
                        <span className="font-mono text-[11px] text-muted-foreground tabular-nums shrink-0">
                          · {selectedTask.triagedAt}
                        </span>
                      )}
                    </div>
                  </div>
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

            {/* Environment & Steps to Reproduce (when present) */}
            {(selectedTask.environment || selectedTask.stepsToReproduce) && (
              <div className="rounded-md border border-border bg-muted/25 p-3 space-y-2.5">
                {selectedTask.environment && (
                  <div className="space-y-1">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground block">
                      Environment
                    </span>
                    <span className="inline-flex items-center rounded border border-border bg-background px-2 py-0.5 text-xs font-mono text-foreground">
                      {selectedTask.environment}
                    </span>
                  </div>
                )}
                {selectedTask.stepsToReproduce && (
                  <div className="space-y-1">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground block">
                      Steps to Reproduce
                    </span>
                    <p className="text-xs text-foreground/90 whitespace-pre-wrap leading-relaxed">
                      {selectedTask.stepsToReproduce}
                    </p>
                  </div>
                )}
              </div>
            )}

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

              <div className="space-y-1.5 block">
                <span className="text-xs font-medium text-muted-foreground inline-flex items-center gap-1">
                  <Calendar className="h-3.5 w-3.5" /> Start Date
                </span>
                <DatePicker
                  className="w-full"
                  value={selectedTask.startDate ?? ''}
                  onValueChange={(next) => updateTask(selectedTask.id, { startDate: next })}
                  clearable
                  weekStartsOn={organization.calendarSettings.weekStartsOn}
                  workingDays={organization.calendarSettings.workingDays}
                  holidayByDate={holidayByDate}
                  aria-label="Start date"
                />
              </div>

              <div className="space-y-1.5 block">
                <span className="text-xs font-medium text-muted-foreground flex items-center justify-between gap-1">
                  <span className="inline-flex items-center gap-1">
                    <Calendar className="h-3.5 w-3.5" /> Due Date
                  </span>
                  {selectedTask.dueDate && (
                    <TaskDueBadge
                      dueDate={selectedTask.dueDate}
                      completed={selectedTask.completed}
                      status={selectedTask.status}
                      compact
                    />
                  )}
                </span>
                <DatePicker
                  className="w-full"
                  value={selectedTask.dueDate}
                  onValueChange={(next) => updateTask(selectedTask.id, { dueDate: next })}
                  clearable
                  weekStartsOn={organization.calendarSettings.weekStartsOn}
                  workingDays={organization.calendarSettings.workingDays}
                  holidayByDate={holidayByDate}
                  aria-label="Due date"
                />
              </div>

              <div className="col-span-2 space-y-1.5">
                <DueDatePresetPills
                  value={selectedTask.dueDate}
                  onChange={(nextIso) => updateTask(selectedTask.id, { dueDate: nextIso })}
                  sprintEndDate={
                    selectedTask.projectId
                      ? sprints.find((s) => s.id === selectedTask.sprintId)?.endDate ??
                        sprints.find(
                          (s) => s.projectId === selectedTask.projectId && s.status === 'active'
                        )?.endDate
                      : undefined
                  }
                />
                {selectedTask.startDate &&
                  selectedTask.dueDate &&
                  selectedTask.dueDate < selectedTask.startDate && (
                    <p className="text-xs text-red-600 dark:text-red-400 flex items-center gap-1">
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                      <span>Due date is earlier than start date.</span>
                    </p>
                  )}
              </div>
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
                    className="w-full flex items-center gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-muted/50 transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.99] cursor-pointer"
                  >
                    <span
                      className={`h-4 w-4 rounded border flex items-center justify-center shrink-0 transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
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
              <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground tabular-nums block">
                Comments &amp; Activity ({(selectedTask.comments?.length ?? 0) + (selectedTask.activityLog?.length ?? 0)})
              </span>

              {(selectedTask.activityLog?.length ?? 0) > 0 && (
                <div className="rounded-md border border-border/80 bg-muted/20 divide-y divide-border/60">
                  {(selectedTask.activityLog ?? []).map((entry) => {
                    const actor = getUserById(entry.actorId);
                    return (
                      <div
                        key={entry.id}
                        className="px-2.5 py-2 flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <UserAvatar user={actor} size="xs" />
                          <span className="text-muted-foreground truncate">{entry.text}</span>
                        </div>
                        <span className="text-[11px] font-mono text-muted-foreground tabular-nums shrink-0">
                          {entry.timestamp}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}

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
                        <span className="text-[11px] font-mono text-muted-foreground tabular-nums shrink-0">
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
                <Tooltip content="Post comment" side="top">
                  <Button
                    type="submit"
                    size="sm"
                    disabled={!commentInput.trim()}
                    className="h-9 px-3"
                    aria-label="Post comment"
                  >
                    <Send className="h-3.5 w-3.5" />
                  </Button>
                </Tooltip>
              </form>
            </div>
          </aside>
        )}
          </>
        )}
      </div>

      {/* Report Issue Modal (Base UI Dialog) */}
      <Dialog open={reportModalOpen} onOpenChange={setReportModalOpen}>
        <DialogContent
          title="Report Issue"
          description="Submit a bug or issue to Triage. A Project Lead will review, assign, and schedule it."
          className="max-w-lg p-0 overflow-hidden max-h-[82vh] flex flex-col"
        >
          <form onSubmit={handleReportIssueSubmit} className="flex flex-col min-h-0 flex-1 overflow-hidden">
            <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
              <label className="space-y-1.5 block">
                <span className="text-xs font-medium text-muted-foreground block">Issue Title</span>
                <input
                  type="text"
                  autoFocus
                  required
                  value={reportTitle}
                  onChange={(e) => setReportTitle(e.target.value)}
                  placeholder="e.g. Checkout 3DS redirect stalls on iOS Safari"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />
              </label>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-muted-foreground block">Type</span>
                  <Select
                    value={reportType}
                    onValueChange={setReportType}
                    options={REPORT_TYPE_SELECT_OPTIONS}
                    aria-label="Report issue type"
                    className="w-full"
                  />
                </div>

                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-muted-foreground block">Priority</span>
                  <Select
                    value={reportPriority}
                    onValueChange={setReportPriority}
                    options={PRIORITY_SELECT_OPTIONS}
                    aria-label="Report priority"
                    className="w-full"
                  />
                </div>

                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-muted-foreground block">
                    Target Project
                  </span>
                  <Select
                    value={reportProjectId}
                    onValueChange={setReportProjectId}
                    options={reportProjectOptions}
                    aria-label="Target project"
                    className="w-full"
                  />
                </div>

                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-muted-foreground block">Assignee</span>
                  <Select
                    value={reportAssigneeId}
                    onValueChange={setReportAssigneeId}
                    options={reportAssigneeOptions}
                    aria-label="Report assignee"
                    className="w-full"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
                <label className="space-y-1.5 block">
                  <span className="text-xs font-medium text-muted-foreground block">
                    Environment <span className="opacity-70">(optional)</span>
                  </span>
                  <input
                    type="text"
                    value={reportEnvironment}
                    onChange={(e) => setReportEnvironment(e.target.value)}
                    placeholder="e.g. iOS 18 Safari · Production"
                    className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                  />
                </label>

                <div className="space-y-1.5 block">
                  <span className="text-xs font-medium text-muted-foreground inline-flex items-center gap-1">
                    <Calendar className="h-3.5 w-3.5" /> Target Due Date{' '}
                    <span className="opacity-70">(optional)</span>
                  </span>
                  <DatePicker
                    className="w-full"
                    value={reportDueDate}
                    onValueChange={setReportDueDate}
                    clearable
                    weekStartsOn={organization.calendarSettings.weekStartsOn}
                    workingDays={organization.calendarSettings.workingDays}
                    holidayByDate={holidayByDate}
                    aria-label="Target due date"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">Requested deadline:</span>
                <DueDatePresetPills
                  value={reportDueDate}
                  onChange={setReportDueDate}
                  sprintEndDate={
                    reportProjectId !== '__general__'
                      ? sprints.find(
                          (s) => s.projectId === reportProjectId && s.status === 'active'
                        )?.endDate
                      : undefined
                  }
                />
              </div>

              <label className="space-y-1.5 block">
                <span className="text-xs font-medium text-muted-foreground block">
                  Steps to Reproduce / Details
                </span>
                <textarea
                  rows={4}
                  value={reportSteps}
                  onChange={(e) => setReportSteps(e.target.value)}
                  placeholder="1. Open...&#10;2. Click...&#10;Expected vs actual behavior..."
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary resize-none"
                />
              </label>
            </div>

            <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
              <Button
                type="button"
                variant="outline"
                onClick={() => setReportModalOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={!reportTitle.trim()}>
                Submit to Triage
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Create Issue Modal (Base UI Dialog) */}
      <Dialog open={createIssueModalOpen} onOpenChange={setCreateIssueModalOpen}>
        <DialogContent
          title="New Issue"
          description="Add an Epic, Story, Task, or Bug to your project sprint or personal backlog."
          className="max-w-xl p-0 overflow-hidden max-h-[82vh] flex flex-col"
        >
          <form onSubmit={handleCreateIssueSubmit} className="flex flex-col min-h-0 flex-1 overflow-hidden">
            <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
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
                        className={`rounded-md border px-2 py-1 text-xs font-medium transition-[background-color,border-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer ${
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

              <div className="space-y-2">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5 block">
                    <span className="text-xs font-medium text-muted-foreground inline-flex items-center gap-1">
                      <Calendar className="h-3.5 w-3.5" /> Start Date
                    </span>
                    <DatePicker
                      className="w-full"
                      value={draftStartDate}
                      onValueChange={setDraftStartDate}
                      clearable
                      weekStartsOn={organization.calendarSettings.weekStartsOn}
                      workingDays={organization.calendarSettings.workingDays}
                      holidayByDate={holidayByDate}
                      aria-label="Start date"
                    />
                  </div>

                  <div className="space-y-1.5 block">
                    <span className="text-xs font-medium text-muted-foreground inline-flex items-center gap-1">
                      <Calendar className="h-3.5 w-3.5" /> Due Date
                    </span>
                    <DatePicker
                      className="w-full"
                      value={draftDueDate}
                      onValueChange={setDraftDueDate}
                      clearable
                      weekStartsOn={organization.calendarSettings.weekStartsOn}
                      workingDays={organization.calendarSettings.workingDays}
                      holidayByDate={holidayByDate}
                      aria-label="Due date"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">Quick deadline:</span>
                  <DueDatePresetPills
                    value={draftDueDate}
                    onChange={setDraftDueDate}
                    sprintEndDate={
                      draftProjectId !== '__none__'
                        ? sprints.find(
                            (s) => s.projectId === draftProjectId && s.status === 'active'
                          )?.endDate
                        : undefined
                    }
                  />
                </div>

                {draftStartDate && draftDueDate && draftDueDate < draftStartDate && (
                  <p className="text-xs text-red-600 dark:text-red-400 flex items-center gap-1">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    <span>Due date cannot be earlier than start date.</span>
                  </p>
                )}
              </div>
            </div>

            <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
              <Button
                type="button"
                variant="outline"
                onClick={() => setCreateIssueModalOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={
                  !draftTitle.trim() ||
                  Boolean(draftStartDate && draftDueDate && draftDueDate < draftStartDate)
                }
              >
                New Issue
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
};
