import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bug,
  GitBranch,
  Kanban,
  Layers,
  List,
  Plus,
  Settings,
} from 'lucide-react';
import { useOrgCalendarSettings } from '../../api/queries/useCalendar';
import { useGuestCollaboratorIds } from '../chat/useGuestCollaboratorIds';
import { useAchilles } from '../../store/AchillesContext';
import { Button } from '../../components/ui/button';
import { ExpandingSearch } from '../../components/ui/ExpandingSearch';
import { MenuGroup, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator } from '../../components/ui/menu';
import { PageHeader, PageMoreMenu } from '../../components/layout/PageHeader';
import { TaskFilterMenu } from './TaskFilterMenu';
import { TaskListTable } from './TaskListTable';
import { countOpenProjectIssues, provenanceColumn } from './taskProvenance';
import { TaskDetailPanel } from './TaskDetailPanel';
import { usePhoneTaskPage } from './usePhoneTaskPage';
import { TaskBoard } from './TaskBoard';
import { SprintBar, TaskBacklog } from './TaskSprints';
import { TaskTimeline } from './TaskTimeline';
import { PhoneTaskGroupMenu, PhoneTaskList, usePhoneTaskGrouping } from './PhoneTaskList';
import { useIsPhone } from '../../lib/phone';
import { TriageEmpty, TriageIdle, TriageQueue, TriageReview } from './TaskTriage';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import type { SelectOption } from '../../components/ui/select';
import {
  canManageProject,
  canTriageProject,
  canViewProject,
} from '../../lib/permissions';
import {
  WORKSPACE_TODAY_ISO,
  computeTimelineWindow,
  getTaskDateBucket,
} from '../../lib/taskDates';
import type {
  TaskIssueType,
  TaskItem,
  TaskPriority,
} from '../../types/achilles';
import { useWorkTeams } from './workTeams/useWorkTeams';
import { WorkTeamsPage } from './workTeams/ui/WorkTeamsPage';
import { FocusSwitcher } from './workTeams/ui/FocusSwitcher';
import { CreateIssueDialog, type CreatedIssueInput, type IssueDraft } from './CreateIssueDialog';
import { ReportIssueDialog, type ReportedIssueInput } from './ReportIssueDialog';

type ProjectViewTab = 'board' | 'backlog' | 'list' | 'timeline';
type MyViewTab = 'list' | 'board';

export const TasksModule: React.FC = () => {
  const {
    currentUser,
    createIssueModalOpen,
    setCreateIssueModalOpen,
    teams,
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
    navigateToEntity,
    getUserById,
    showToast,
  } = useAchilles();
  const isPhone = useIsPhone();
  const [phoneGrouping, setPhoneGrouping] = usePhoneTaskGrouping();
  const calSettings = useOrgCalendarSettings();
  const workTeams = useWorkTeams();

  const holidayByDate = useMemo(
    () => new Map(calSettings.holidays.map((h) => [h.date, h] as const)),
    [calSettings.holidays]
  );

  const [projectView, setProjectView] = useState<ProjectViewTab>('board');
  const [myView, setMyView] = useState<MyViewTab>('list');
  const [searchQuery, setSearchQuery] = useState('');
  const [issueTypeFilter, setIssueTypeFilter] = useState<TaskIssueType | 'all'>('all');
  const [priorityFilter, setPriorityFilter] = useState<TaskPriority | 'all'>('all');
  const [assigneeFilter, setAssigneeFilter] = useState<string>('all');

  const [quickTitle, setQuickTitle] = useState('');

  // Create Sprint inline form state

  // Drawer interactive inputs

  // Create Issue Dialog state. Open state lives in context so AppRail and CommandPalette can open it.
  const [createDefaults, setCreateDefaults] = useState<IssueDraft>(() => ({
    projectId: activeProjectId || '__none__',
    teamId: '__none__',
    type: 'story',
    title: '',
    notes: '',
    status: 'todo',
    priority: 'medium',
    assigneeId: currentUser.id,
    sprintId: '__backlog__',
    epicId: '__none__',
    points: '3',
    startDate: WORKSPACE_TODAY_ISO,
    dueDate: '2026-12-10',
    labels: ['frontend'],
  }));
  const [pendingTeamAssign, setPendingTeamAssign] = useState<{ taskId: string; teamId: string } | null>(null);

  // Report Issue Dialog state
  const [reportModalOpen, setReportModalOpen] = useState(false);
  const [reportDefaultProjectId, setReportDefaultProjectId] = useState<string>('__general__');

  const isGuest = currentUser.orgRole === 'guest';

  const viewableProjects = useMemo(
    () =>
      projects.filter(
        (p) => p.status !== 'archived' && canViewProject(currentUser, p, teams)
      ),
    [projects, currentUser, teams]
  );

  const guestCollaboratorIds = useGuestCollaboratorIds();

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

  // Follows the project's own numbering ("Sprint 13" after "Sprint 12"), not the number of sprints.
  const nextSprintName = `Sprint ${
    projectSprints.reduce((max, sp) => Math.max(max, Number(/(\d+)\s*$/.exec(sp.name)?.[1] ?? 0)), projectSprints.length) + 1
  }`;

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
      if (q) {
        const matchTitle = t.title.toLowerCase().includes(q);
        const matchKey = t.key?.toLowerCase().includes(q) ?? false;
        const matchEnv = t.environment?.toLowerCase().includes(q) ?? false;
        if (!matchTitle && !matchKey && !matchEnv) return false;
      }
      return true;
    });
  }, [allTriageIssues, searchQuery]);

  const selectedTriageIssue = useMemo(
    () =>
      visibleTriageIssues.find((t) => t.id === selectedTaskId) ??
      visibleTriageIssues[0] ??
      null,
    [visibleTriageIssues, selectedTaskId]
  );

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
      // The phone has one list, whatever view a wider screen was left on.
      if (t.completed && (myView === 'list' || isPhone)) return false;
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
    isPhone,
  ]);

  // Project scope metrics & slices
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
  // Triage reviews its issue in place, without the details.
  const detailOpen = selectedTask !== null && (taskScope !== 'triage' || Boolean(workTeams.enabled && workTeams.page));
  const pageRoot = usePhoneTaskPage(isPhone && detailOpen, () => setSelectedTaskId(null));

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

  const filterLabelMap: Record<string, string> = {
    today: 'Today',
    upcoming: 'Upcoming',
    overdue: 'Overdue',
    completed: 'Completed',
    all: 'All',
  };

  const openReportIssueDialog = (defaultProjId?: string) => {
    setReportDefaultProjectId(
      defaultProjId ??
        (taskScope === 'project'
          ? resolvedActiveProjectId || '__general__'
          : scopedProject?.id ?? '__general__')
    );
    setReportModalOpen(true);
  };

  const handleReportIssueSubmit = (input: ReportedIssueInput) => {
    const created = reportIssue(input);
    setReportModalOpen(false);
    setTaskScope('triage');
    setSelectedTaskId(created.id);
  };

  const buildCreateIssueDefaults = (overrides?: { projectId?: string; teamId?: string }): IssueDraft => {
    const targetProjId =
      overrides?.projectId ??
      (taskScope === 'project'
        ? resolvedActiveProjectId || viewableProjects[0]?.id || '__none__'
        : scopedProject?.id ?? viewableProjects[0]?.id ?? '__none__');
    const projActiveSprint = sprints.find(
      (s) => s.projectId === targetProjId && s.status === 'active'
    );
    const projEpic = tasks.find((t) => t.projectId === targetProjId && t.issueType === 'epic');
    return {
      projectId: targetProjId,
      teamId: overrides?.teamId ?? '__none__',
      type: 'story',
      title: '',
      notes: '',
      status: 'todo',
      priority: 'medium',
      assigneeId: currentUser.id,
      sprintId: projActiveSprint?.id ?? '__backlog__',
      epicId: projEpic?.id ?? '__none__',
      points: '3',
      startDate: WORKSPACE_TODAY_ISO,
      dueDate: projActiveSprint?.endDate ?? '2026-12-10',
      labels: ['frontend'],
    };
  };

  const createDefaultsPreparedRef = useRef(false);
  const buildCreateDefaultsRef = useRef(buildCreateIssueDefaults);
  useEffect(() => {
    buildCreateDefaultsRef.current = buildCreateIssueDefaults;
  });
  useEffect(() => {
    if (!createIssueModalOpen) {
      createDefaultsPreparedRef.current = false;
      return;
    }
    if (createDefaultsPreparedRef.current) return;
    createDefaultsPreparedRef.current = true;
    setCreateDefaults(buildCreateDefaultsRef.current());
  }, [createIssueModalOpen]);

  const openCreateIssueDialog = (overrides?: { projectId?: string; teamId?: string }) => {
    createDefaultsPreparedRef.current = true;
    setCreateDefaults(buildCreateIssueDefaults(overrides));
    setCreateIssueModalOpen(true);
  };

  const openWorkTeamsCreate = (defaults: { teamId?: string; projectId?: string }) => {
    openCreateIssueDialog({ projectId: defaults.projectId ?? '__none__', teamId: defaults.teamId });
  };

  useEffect(() => {
    if (!pendingTeamAssign) return;
    if (!tasks.some((t) => t.id === pendingTeamAssign.taskId)) return;
    const problem = workTeams.assign(pendingTeamAssign.taskId, pendingTeamAssign.teamId);
    setPendingTeamAssign(null);
    if (problem) showToast('Team not assigned', problem, 'info');
  }, [pendingTeamAssign, tasks, workTeams, showToast]);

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
    // On a phone the detail would cover the list, where the next one may be typed.
    if (!isPhone) setSelectedTaskId(id);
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

  const handleCreateIssueSubmit = (input: CreatedIssueInput) => {
    const { teamId, ...taskInput } = input;
    const proj = projects.find((p) => p.id === input.projectId);
    const newId = addTask({
      ...taskInput,
      projectId: input.projectId,
      sourceType: 'personal',
      sourceLabel: proj ? proj.name : 'Personal To-Do',
    });
    setCreateIssueModalOpen(false);
    setSelectedTaskId(newId);
    if (workTeams.enabled && teamId) setPendingTeamAssign({ taskId: newId, teamId });
    showToast('Issue created', `${input.title} added to ${proj ? proj.name : 'My Tasks'}.`, 'success');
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

  // My tasks on a phone is one grouped list; group by Status stands in for the Board.
  const phoneMy = isPhone && taskScope === 'my';

  const currentTabIsBoard =
    (taskScope === 'project' && projectView === 'board') ||
    (taskScope === 'my' && myView === 'board' && !phoneMy);

  const pageTitle =
    taskScope === 'project' && activeProject
      ? activeProject.name
      : taskScope === 'triage'
        ? 'Triage'
        : taskScope === 'reported'
          ? 'Reported by me'
          : filterLabelMap[tasksFilter] ?? 'Today';

  const currentTabIsList =
    (taskScope === 'project' && projectView === 'list') ||
    (taskScope === 'my' && myView === 'list' && !phoneMy);

  const narrowed =
    searchQuery.trim() !== '' || tasksSourceFilter !== 'all' || issueTypeFilter !== 'all' || priorityFilter !== 'all' || assigneeFilter !== 'all';

  const quickAdd = (
    <form
      onSubmit={handleQuickAdd}
      className="flex h-11 items-center gap-2 rounded-md px-2.5 max-md:gap-[18px] max-md:pl-0 text-fg-3 transition-colors duration-150 hover:bg-hover focus-within:bg-hover"
    >
      <Plus className="h-4 w-4 shrink-0" />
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
        aria-label="Add a task"
        className="flex-1 bg-transparent text-sm max-md:text-base text-foreground placeholder:text-fg-3 focus:outline-none"
      />
      {quickTitle.trim() && (
        <Button type="submit" size="sm">
          Add
        </Button>
      )}
    </form>
  );

  const currentWorkPage = workTeams.enabled ? workTeams.page : null;
  const workPageBack =
    currentWorkPage?.kind === 'team'
      ? teams.find((t) => t.id === currentWorkPage.teamId)?.name ?? 'Team'
      : currentWorkPage?.kind === 'roster'
        ? workTeams.contexts.find((c) => c.key === currentWorkPage.context)?.name ?? 'Teams'
        : pageTitle;
  const detailPanel = selectedTask ? (
    <TaskDetailPanel
      key={selectedTask.id}
      task={selectedTask}
      onClose={() => setSelectedTaskId(null)}
      onOpenTask={setSelectedTaskId}
      tasksByKey={tasksByKey}
      assigneeOptions={assigneeOptions}
      projectOptions={projectOptions}
      sprints={selectedTaskSprints}
      epics={selectedTaskEpics}
      sprintEndDate={
        selectedTask.projectId
          ? sprints.find((s) => s.id === selectedTask.sprintId)?.endDate ??
            sprints.find((s) => s.projectId === selectedTask.projectId && s.status === 'active')?.endDate
          : undefined
      }
      weekStartsOn={calSettings.weekStartsOn}
      workingDays={calSettings.workingDays}
      holidayByDate={holidayByDate}
      phone={isPhone ? { back: workPageBack } : undefined}
    />
  ) : null;

  return (
    <div {...pageRoot} className="h-full flex flex-col bg-background overflow-hidden outline-none">
      {currentWorkPage ? (
        <>
          <FocusSwitcher teams={workTeams} />
          <div className="flex-1 flex min-h-0 overflow-hidden">
            <WorkTeamsPage onCreateWork={openWorkTeamsCreate} />
            {detailPanel}
          </div>
        </>
      ) : (
        <>
      <PageHeader
        title={pageTitle}
        count={
          taskScope === 'triage'
              ? allTriageIssues.length
              : taskScope === 'reported'
                ? reportedByMeIssues.length
                : taskScope === 'project'
                  ? countOpenProjectIssues(tasks, resolvedActiveProjectId)
                  : filteredTasks.length
        }
        leading={
          taskScope === 'project' && activeProject ? (
            <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: activeProject.color }} />
          ) : undefined
        }
      >
        <ExpandingSearch value={searchQuery} onChange={setSearchQuery} label={taskScope === 'triage' ? 'Search triage' : 'Search tasks'} />
        {(taskScope === 'project' || taskScope === 'my') && (
          <TaskFilterMenu
            value={{ source: tasksSourceFilter, type: issueTypeFilter, priority: priorityFilter, assignee: assigneeFilter }}
            onChange={(next) => {
              if (next.source) setTasksSourceFilter(next.source);
              if (next.type) setIssueTypeFilter(next.type);
              if (next.priority) setPriorityFilter(next.priority);
              if (next.assignee) setAssigneeFilter(next.assignee);
            }}
            assigneeOptions={assigneeOptions}
          />
        )}
        {taskScope === 'project' ? (
          <SegmentedControl<ProjectViewTab>
            size="sm"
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
        ) : phoneMy ? (
          <PhoneTaskGroupMenu value={phoneGrouping} onChange={setPhoneGrouping} />
        ) : taskScope === 'my' ? (
          <SegmentedControl<MyViewTab>
            size="sm"
            value={myView}
            onValueChange={setMyView}
            ariaLabel="My tasks view"
            options={[
              { value: 'list', label: 'List', icon: <List className="h-3.5 w-3.5" /> },
              { value: 'board', label: 'Board', icon: <Kanban className="h-3.5 w-3.5" /> },
            ]}
          />
        ) : null}
        {taskScope === 'project' && activeProject && (
          <PageMoreMenu>
            <MenuItem onClick={() => openReportIssueDialog(resolvedActiveProjectId)}>
              <Bug className="h-4 w-4 text-muted-foreground" />
              Report an issue
            </MenuItem>
            {canManageActiveProject && (
              <MenuItem onClick={() => openEditProjectDialog(activeProject.id)}>
                <Settings className="h-4 w-4 text-muted-foreground" />
                Edit project
              </MenuItem>
            )}
            {canManageActiveProject && teams.length > 0 && (
              <>
                <MenuSeparator />
                <MenuGroup>
                  <MenuLabel>Owner team</MenuLabel>
                  <MenuRadioGroup
                    value={activeProject.ownerTeamId ?? '__none__'}
                    onValueChange={(next: string) =>
                      updateProject(activeProject.id, { ownerTeamId: next === '__none__' ? undefined : next })
                    }
                  >
                    {projectOwnerTeamOptions.map((o) => (
                      <MenuRadioItem key={o.value} value={o.value}>
                        {o.value === '__none__' ? 'Cross-functional' : teams.find((t) => t.id === o.value)?.name ?? o.label}
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuGroup>
              </>
            )}
          </PageMoreMenu>
        )}
        {taskScope === 'triage' || taskScope === 'reported' ? (
          <Button size="sm" onClick={() => openReportIssueDialog()} className="h-8 text-[13px]">
            <Plus className="h-4 w-4" />
            Report issue
          </Button>
        ) : (
          <Button size="sm" aria-label="New task" onClick={() => openCreateIssueDialog()} className={phoneMy ? 'h-8 w-8 p-0' : 'h-8 text-[13px]'}>
            <Plus className="h-4 w-4" />
            {!phoneMy && 'New task'}
          </Button>
        )}
      </PageHeader>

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

      <FocusSwitcher teams={workTeams} />

      {/* Main Content + Right-Side Issue Drawer */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {taskScope === 'triage' ? (
          <div className="flex-1 flex min-h-0 overflow-hidden">
            <TriageQueue
              issues={visibleTriageIssues}
              projects={projects}
              getUser={getUserById}
              fallbackReporterId={currentUser.id}
              selectedId={selectedTriageIssue?.id ?? null}
              onSelect={setSelectedTaskId}
              empty={
                <TriageEmpty
                  projectName={scopedProject?.name}
                  onShowAll={() => setActiveProjectScope(null)}
                  onReport={() => openReportIssueDialog()}
                />
              }
            />
            <div className="min-w-0 flex-1 overflow-y-auto">
              {selectedTriageIssue ? (
                (() => {
                  const project = selectedTriageIssue.projectId
                    ? projects.find((p) => p.id === selectedTriageIssue.projectId)
                    : undefined;
                  return (
                    <TriageReview
                      key={selectedTriageIssue.id}
                      issue={selectedTriageIssue}
                      project={project}
                      lead={project ? getUserById(project.leadId) : undefined}
                      reporter={getUserById(selectedTriageIssue.reporterId ?? currentUser.id)}
                      canTriage={canTriageProject(currentUser, project, teams)}
                      projects={projects}
                      projectOptions={projectOnlyOptions}
                      assigneeOptions={assigneeOptions}
                      sprints={sprints}
                      defaultProjectId={viewableProjects[0]?.id ?? '__none__'}
                      fallbackAssigneeId={currentUser.id}
                      getUser={getUserById}
                      onOpenSource={() => navigateToEntity(selectedTriageIssue.sourceModule, selectedTriageIssue.sourceEntityId)}
                      onAccept={(destination, draft) => acceptTriageIssue(selectedTriageIssue.id, { destination, ...draft })}
                      onDecline={(decision, note) => declineTriageIssue(selectedTriageIssue.id, decision, note)}
                      weekStartsOn={calSettings.weekStartsOn}
                      workingDays={calSettings.workingDays}
                      holidayByDate={holidayByDate}
                    />
                  );
                })()
              ) : (
                <TriageIdle />
              )}
            </div>
          </div>
        ) : (
          <>
            <div
              className={`flex-1 px-6 py-4 pb-24 space-y-4 ${
                taskScope === 'project' && projectView === 'timeline' ? 'flex min-h-0 flex-col overflow-hidden' : 'overflow-y-auto'
              }`}
            >
              {/* REPORTED BY ME VIEW */}
              {taskScope === 'reported' && (
                <TaskListTable
                  ariaLabel="Reported by me"
                  tasks={reportedByMeIssues}
                  projects={projects}
                  getUser={getUserById}
                  selectedId={selectedTaskId}
                  onOpen={setSelectedTaskId}
                  onToggle={toggleTask}
                  showDone={false}
                  extraColumns={[provenanceColumn(projects, getUserById)]}
                  omitColumns={['assignee', 'points']}
                  empty={
                    scopedProject ? (
                      <span className="inline-flex flex-col items-center gap-2">
                        <span>You haven't reported anything in {scopedProject.name}.</span>
                        <Button variant="ghost" size="sm" onClick={() => setActiveProjectScope(null)}>
                          Show all projects
                        </Button>
                      </span>
                    ) : (
                      'Issues you report show up here, with where they stand.'
                    )
                  }
                />
              )}

              {/* BOARD (project: the active sprint; my tasks: everything in view) */}
          {currentTabIsBoard && (
            <>
              {taskScope === 'project' && (
                <SprintBar
                  sprint={activeSprint}
                  stats={sprintPointsStats}
                  onComplete={completeSprint}
                  onOpenBacklog={() => setProjectView('backlog')}
                />
              )}
              <TaskBoard
                tasks={taskScope === 'project' ? activeSprintIssues : filteredTasks}
                getUser={getUserById}
                epicsById={epicsById}
                selectedId={selectedTaskId}
                onOpen={setSelectedTaskId}
                onMove={(id, status) => updateTask(id, { status })}
                backlogInTodo={taskScope === 'my'}
              />
            </>
          )}

          {/* PROJECT BACKLOG VIEW */}
          {taskScope === 'project' && projectView === 'backlog' && (
            <TaskBacklog
              activeSprint={activeSprint}
              plannedSprints={plannedSprints}
              sprintItems={(spr) => filteredTasks.filter((t) => t.sprintId === spr.id && t.issueType !== 'epic')}
              backlogItems={filteredTasks.filter(
                (t) =>
                  t.issueType !== 'epic' &&
                  (!t.sprintId || !projectSprints.some((s) => s.id === t.sprintId && s.status !== 'completed'))
              )}
              projects={projects}
              getUser={getUserById}
              selectedId={selectedTaskId}
              onOpen={setSelectedTaskId}
              onToggle={toggleTask}
              sprintOptions={getSprintSelectOptions(resolvedActiveProjectId)}
              onMoveToSprint={handleMoveToSprint}
              onStartSprint={startSprint}
              onCompleteSprint={completeSprint}
              onCreateSprint={(name, goal) =>
                resolvedActiveProjectId && createSprint(resolvedActiveProjectId, name || nextSprintName, goal)
              }
              nextSprintName={nextSprintName}
            />
          )}

          {phoneMy && (
            <>
              <PhoneTaskList
                tasks={filteredTasks}
                projects={projects}
                grouping={phoneGrouping}
                onOpen={setSelectedTaskId}
                onUpdate={updateTask}
                empty={
                  <>
                    <span>
                      {narrowed ? 'No tasks match this view.' : scopedProject ? `Nothing for you in ${scopedProject.name} here.` : 'Nothing here. Enjoy the quiet.'}
                    </span>
                    {scopedProject && (
                      <Button variant="ghost" onClick={() => setActiveProjectScope(null)} className="h-10">
                        Show all projects
                      </Button>
                    )}
                  </>
                }
              />
              {quickAdd}
            </>
          )}

          {/* LIST VIEW (My Tasks List OR Project List) */}
          {currentTabIsList && (
            <>
              <TaskListTable
                tasks={filteredTasks}
                projects={projects}
                getUser={getUserById}
                selectedId={selectedTaskId}
                onOpen={setSelectedTaskId}
                onToggle={toggleTask}
                showProject={taskScope !== 'project'}
                empty={
                  taskScope === 'my' && scopedProject ? (
                    <span className="inline-flex flex-col items-center gap-2">
                      <span>No tasks in {scopedProject.name} match this view.</span>
                      <Button variant="ghost" size="sm" onClick={() => setActiveProjectScope(null)}>
                        Show all projects
                      </Button>
                    </span>
                  ) : (
                    'No tasks match this view.'
                  )
                }
              />
              {quickAdd}
            </>
          )}

          {/* PROJECT TIMELINE (ROADMAP) VIEW */}
          {taskScope === 'project' && projectView === 'timeline' && (
            <TaskTimeline
              groups={timelineGroups.groups}
              unlinked={timelineGroups.unlinked}
              window={timelineWindow}
              selectedId={selectedTaskId}
              onOpen={setSelectedTaskId}
            />
          )}
        </div>

        {detailPanel}
          </>
        )}
      </div>
        </>
      )}

      <ReportIssueDialog
        open={reportModalOpen}
        onOpenChange={setReportModalOpen}
        defaultProjectId={reportDefaultProjectId}
        projectOptions={reportProjectOptions}
        assigneeOptions={reportAssigneeOptions}
        sprints={sprints}
        weekStartsOn={calSettings.weekStartsOn}
        workingDays={calSettings.workingDays}
        holidayByDate={holidayByDate}
        onSubmit={handleReportIssueSubmit}
      />
      <CreateIssueDialog
        open={createIssueModalOpen}
        onOpenChange={setCreateIssueModalOpen}
        defaults={createDefaults}
        projectOptions={projectOptions}
        assigneeOptions={assigneeOptions}
        teamOptions={teams.map((t) => ({ value: t.id, label: t.name }))}
        showTeam={workTeams.enabled}
        sprints={sprints}
        tasks={tasks}
        weekStartsOn={calSettings.weekStartsOn}
        workingDays={calSettings.workingDays}
        holidayByDate={holidayByDate}
        onSubmit={handleCreateIssueSubmit}
      />
    </div>
  );
};
