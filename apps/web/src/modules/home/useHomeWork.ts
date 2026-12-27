import { useCallback, useMemo } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useAccess } from '../../api/AccessProvider';
import type { WorkItemListQuery } from '../../api/clients/work/items';
import { useAchilles } from '../../store/AchillesContext';
import type { TaskProject, TaskStatus } from '../../types/achilles';
import { compareByDueDate, isTaskDueToday, isTaskOverdue, WORKSPACE_TODAY_ISO } from '../../lib/taskDates';
import { todayIsoLocal } from '../tasks/serverWork/items/labels';
import { flattenPages } from '../tasks/serverWork/items/queries';
import { useWorkClients, useWorkScope, workKeys, workReadRetry } from '../tasks/serverWork/items/api';
import { useServerNavigation, useWorkQueryClient } from '../tasks/serverWork/navigation';
import { useWorkNavigation } from '../tasks/workShell/workNavStore';
import { useWorkSurface } from '../tasks/workShell/useWorkSurface';
import { isTaskArchived } from '../tasks/registryWork/workRules';

export type HomeWorkStatus = 'ready' | 'loading' | 'error' | 'denied' | 'hidden';
export type HomeWorkRoute = 'demo' | 'api' | 'hidden';

export interface HomeWorkItem {
  id: string;
  title: string;
  key?: string;
  dueDate: string;
  completed: boolean;
  status?: TaskStatus;
}

export interface HomeProjectProgress {
  project: Pick<TaskProject, 'id' | 'name' | 'color'>;
  /** The server has no per-project totals yet, so API rows leave this out instead of guessing. */
  progress?: { done: number; total: number };
}

export interface HomeWorkView {
  route: HomeWorkRoute;
  status: HomeWorkStatus;
  tasks: HomeWorkItem[];
  /** The day due dates are compared with: the real one for server work, the demo's fixed one otherwise. */
  todayIso: string;
  dueTodayCount: number;
  overdueTaskCount: number;
  hiddenCount: number;
  projectProgress: HomeProjectProgress[];
  scopedProject: TaskProject | null;
  focusActive: boolean;
  focusName: string | null;
  canCompleteInline: boolean;
  error: unknown;
  nextPageError: unknown;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  openTask: (id: string) => void;
  completeTask: (id: string) => void;
  openProject: (id: string) => void;
  openAll: () => void;
  clearFocus: () => void;
  retry: () => void;
  fetchNextPage: () => void;
}

const OPEN_CATEGORIES = ['backlog', 'todo', 'in_progress', 'in_review'] as const;
const API_PAGE_SIZE = 50;

function isOpenTask(task: {
  completed: boolean;
  status: TaskStatus;
  issueType?: string;
}): boolean {
  return (
    !task.completed &&
    task.status !== 'done' &&
    task.status !== 'declined' &&
    task.status !== 'triage' &&
    task.issueType !== 'epic'
  );
}

function toHomeItem(task: HomeWorkItem): HomeWorkItem {
  return {
    id: task.id,
    title: task.title,
    key: task.key,
    dueDate: task.dueDate,
    completed: task.completed,
    status: task.status,
  };
}

function refused(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    [401, 403, 404].includes(Number((error as { status?: unknown }).status))
  );
}

function useApiWork(enabled: boolean) {
  const nav = useServerNavigation();
  const { items, contexts } = useWorkClients();
  const scope = useWorkScope();
  const queryClient = useWorkQueryClient();

  const focusKind = nav.focusKey?.startsWith('product:')
    ? 'product'
    : nav.focusKey?.startsWith('project:')
      ? 'project'
      : undefined;
  const focusId = focusKind && nav.focusKey ? nav.focusKey.slice(focusKind.length + 1) : undefined;

  const query = useMemo<WorkItemListQuery>(() => {
    const next: WorkItemListQuery = {
      assigneeId: scope.userId,
      category: [...OPEN_CATEGORIES],
      archive: 'exclude',
      sort: 'dueOn',
      limit: API_PAGE_SIZE,
    };
    if (focusKind && focusId) {
      next.focusKind = focusKind;
      next.focusId = focusId;
    }
    return next;
  }, [scope.userId, focusKind, focusId]);

  const result = useInfiniteQuery(
    {
      queryKey: workKeys.list(scope, query),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) =>
        items.listWorkItems({ ...query, cursor: pageParam ?? undefined }, signal),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      enabled,
      retry: workReadRetry(queryClient),
    },
    queryClient,
  );

  const loadedRows = useMemo(() => {
    if (!enabled || (result.isError && refused(result.error))) return [];
    return flattenPages<{
      id: string;
      key: string;
      title: string;
      dueOn?: string | null;
      typeKey: string;
      category: string;
      isArchived: boolean;
    }>(result.data?.pages ?? [])
      .filter((row) => row.typeKey !== 'epic' && !row.isArchived)
      .map((row) => ({
        id: row.id,
        title: row.title,
        key: row.key,
        dueDate: row.dueOn ?? '',
        completed: false,
        status: (OPEN_CATEGORIES as readonly string[]).includes(row.category)
          ? (row.category as TaskStatus)
          : undefined,
      }));
  }, [enabled, result.data, result.isError, result.error]);

  const nextPageError =
    enabled && result.isFetchNextPageError && !refused(result.error) && loadedRows.length > 0
      ? result.error
      : null;
  const rows = !enabled || (result.isError && !nextPageError) ? [] : loadedRows;

  const projectList = useInfiniteQuery(
    {
      queryKey: workKeys.projects(scope),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) =>
        contexts.listProjects({ limit: API_PAGE_SIZE, cursor: pageParam ?? undefined }, signal),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      enabled,
      retry: workReadRetry(queryClient),
    },
    queryClient,
  );
  const focusProduct = useQuery(
    {
      queryKey: [...workKeys.root(scope), 'home-product', focusKind === 'product' ? focusId : ''],
      queryFn: ({ signal }) => contexts.getProduct(focusId!, signal),
      enabled: enabled && focusKind === 'product' && Boolean(focusId),
      retry: workReadRetry(queryClient),
    },
    queryClient,
  );
  const allProjects = projectList.isError ? [] : flattenPages(projectList.data?.pages ?? []);
  const focusName = focusKind === 'project'
    ? allProjects.find((project) => project.id === focusId)?.name ?? null
    : focusKind === 'product' && !focusProduct.isError ? focusProduct.data?.name ?? null : null;
  const projects = allProjects
    .filter((project) => project.state !== 'archived' && (focusKind !== 'project' || project.id === focusId))
    .slice(0, 4)
    .map((project) => ({ project: { id: project.id, name: project.name, color: project.color } }));

  let status: HomeWorkStatus = 'ready';
  if (enabled) {
    if (result.isLoading) status = 'loading';
    else if (result.isError && !nextPageError) status = refused(result.error) ? 'denied' : 'error';
  }

  return {
    nav,
    query,
    result,
    rows,
    status,
    nextPageError,
    focusKey: nav.focusKey,
    focusName,
    projects,
  };
}

export function useHomeWork(): HomeWorkView {
  const route = useAccess().route('tasks');
  const app = useAchilles();
  const nav = useWorkNavigation();
  const surface = useWorkSurface(nav.open);
  const api = useApiWork(route === 'api');

  const demo = useMemo(() => {
    const focus = surface.teams.focus;
    const open = surface.items.filter(isOpenTask);
    const focused = focus ? open.filter((task) => surface.inContext(task, focus)) : open;
    const mine = focused
      .filter((task) => task.assigneeId === app.currentUser.id && !isTaskArchived(task, surface.projects))
      .sort(compareByDueDate)
      .map<HomeWorkItem>((task) => toHomeItem(task));
    const allMine = open
      .filter((task) => task.assigneeId === app.currentUser.id && !isTaskArchived(task, surface.projects))
      .sort(compareByDueDate)
      .map<HomeWorkItem>((task) => toHomeItem(task));
    const scopedProject =
      focus?.startsWith('project:')
        ? surface.projects.find(
            (project) =>
              project.id === focus.slice('project:'.length) &&
              project.status !== 'archived',
          ) ?? null
        : null;
    const focusContext = focus
      ? surface.teams.contexts.find((context) => context.key === focus)
      : undefined;
    const projectProgress = surface.projects
      .filter((project) => project.status !== 'archived')
      .map((project) => {
        const own = surface.items.filter(
          (task) =>
            task.projectId === project.id &&
            task.issueType !== 'epic' &&
            task.status !== 'triage' &&
            task.status !== 'declined' &&
            (!focus || surface.inContext(task, focus)),
        );
        const done = own.filter((task) => task.completed || task.status === 'done').length;
        return { project, progress: { done, total: own.length } };
      })
      .filter((row) => row.progress.total > 0)
      .slice(0, 4);
    return {
      tasks: mine,
      hiddenCount: mine.length < allMine.length ? allMine.length - mine.length : 0,
      projectProgress,
      scopedProject,
      focusActive: focus !== null,
      focusName: focusContext?.name ?? null,
    };
  }, [app.currentUser.id, surface]);

  const openTask = useCallback(
    (id: string) => {
      if (route === 'demo') surface.open({ kind: 'item', id });
      else if (route === 'api') api.nav.open({ kind: 'item', id });
    },
    [route, surface, api.nav],
  );

  const completeTask = useCallback(
    (id: string) => {
      if (route === 'demo') app.toggleTask(id);
    },
    [route, app],
  );

  const openProject = useCallback(
    (id: string) => {
      if (route === 'demo') surface.open({ kind: 'project', id, tab: 'overview' });
      else if (route === 'api') api.nav.open({ kind: 'project', id, tab: 'overview' });
    },
    [route, surface, api.nav],
  );

  const openAll = useCallback(() => {
    if (route === 'api') api.nav.open({ kind: 'my' });
    else if (route === 'demo') app.setActiveModule('tasks');
  }, [route, app, api.nav]);

  const clearFocus = useCallback(() => {
    if (route === 'demo') surface.teams.setFocus(null);
    else if (route === 'api') api.nav.setFocus(null);
  }, [route, surface, api.nav]);

  if (route === 'api') {
    const todayIso = todayIsoLocal();
    return {
      route,
      status: api.status,
      tasks: api.rows,
      todayIso,
      dueTodayCount: api.rows.filter((task) => isTaskDueToday(task.dueDate, task.completed, task.status, todayIso)).length,
      overdueTaskCount: api.rows.filter((task) => isTaskOverdue(task.dueDate, task.completed, task.status, todayIso)).length,
      hiddenCount: 0,
      projectProgress: api.projects,
      scopedProject: null,
      focusActive: api.focusKey !== null,
      focusName: api.focusName,
      canCompleteInline: false,
      error: api.result.error,
      nextPageError: api.nextPageError,
      hasNextPage: api.status === 'ready' && Boolean(api.result.hasNextPage),
      isFetchingNextPage: api.result.isFetchingNextPage,
      openTask,
      completeTask,
      openProject,
      openAll,
      clearFocus,
      retry: () => { void api.result.refetch(); },
      fetchNextPage: () => { void api.result.fetchNextPage(); },
    };
  }

  if (route === 'hidden') {
    return {
      route,
      status: 'hidden',
      tasks: [],
      todayIso: WORKSPACE_TODAY_ISO,
      dueTodayCount: 0,
      overdueTaskCount: 0,
      hiddenCount: 0,
      projectProgress: [],
      scopedProject: null,
      focusActive: false,
      focusName: null,
      canCompleteInline: false,
      error: null,
      nextPageError: null,
      hasNextPage: false,
      isFetchingNextPage: false,
      openTask,
      completeTask,
      openProject,
      openAll,
      clearFocus,
      retry: () => {},
      fetchNextPage: () => {},
    };
  }

  return {
    route,
    status: 'ready',
    tasks: demo.tasks,
    todayIso: WORKSPACE_TODAY_ISO,
    dueTodayCount: demo.tasks.filter((task) => isTaskDueToday(task.dueDate, task.completed, task.status)).length,
    overdueTaskCount: demo.tasks.filter((task) => isTaskOverdue(task.dueDate, task.completed, task.status)).length,
    hiddenCount: demo.hiddenCount,
    projectProgress: demo.projectProgress,
    scopedProject: demo.scopedProject,
    focusActive: demo.focusActive,
    focusName: demo.focusName,
    canCompleteInline: true,
    error: null,
    nextPageError: null,
    hasNextPage: false,
    isFetchingNextPage: false,
    openTask,
    completeTask,
    openProject,
    openAll,
    clearFocus,
    retry: () => {},
    fetchNextPage: () => {},
  };
}
