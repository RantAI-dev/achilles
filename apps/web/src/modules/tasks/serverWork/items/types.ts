import type { PatchWorkItem, WorkItemListQuery } from '../../../../api/clients/work/items';

import type { TasksFilter } from '../../../../store/types';

export type WorkItemChanges = PatchWorkItem['changes'];

export interface WorkScope {
  epoch: number;
  orgId: string;
  userId: string;
}

export type WorkLayout = 'List' | 'Board' | 'Timeline';

export type WorkSort = 'Manual order' | 'Due date' | 'Priority' | 'Title' | 'Key' | 'Recently updated';

export type WorkGroup = '' | 'Project' | 'Team' | 'Assignee' | 'Type' | 'Status';

export type ArchiveFilter = 'exclude' | 'include' | 'only';

export interface ColumnPrefs {
  start: boolean;
  priority: boolean;
  labels: boolean;
}

export const DEFAULT_COLUMNS: ColumnPrefs = {
  start: false,
  priority: true,
  labels: false,
};

export interface WorkFilterState {
  q: string;
  productId: string;
  projectId: string;
  teamId: string;
  assigneeId: string;
  typeKey: string;
  category: string;
  priority: string;
  label: string;
  dueFromOn: string;
  dueToOn: string;
  blocker: '' | 'blocked' | 'ready';
  archive: ArchiveFilter;
}

export const DEFAULT_FILTERS: WorkFilterState = {
  q: '',
  productId: '',
  projectId: '',
  teamId: '',
  assigneeId: '',
  typeKey: '',
  category: '',
  priority: '',
  label: '',
  dueFromOn: '',
  dueToOn: '',
  blocker: '',
  archive: 'exclude',
};

export interface WorkListContext {
  projectId?: string;
  productId?: string;
  teamId?: string;
  mine?: boolean;
  personalBucket?: TasksFilter;
}

/** The most the server returns at once. */
export const WORK_PAGE_SIZE = 100;

const SORT_PARAM: Record<WorkSort, string> = {
  'Manual order': 'rank',
  'Due date': 'dueOn',
  Priority: '-priority',
  Title: 'title',
  Key: 'key',
  'Recently updated': '-updatedAt',
};

export function sortToParam(sort: WorkSort): string {
  return SORT_PARAM[sort];
}

/** Restores the legacy sort control from a stored server sort key. */
export function sortFromParam(raw: string): WorkSort {
  const field = raw.startsWith('-') ? raw.slice(1) : raw;
  if (field === 'rank') return 'Manual order';
  if (field === 'priority') return 'Priority';
  if (field === 'title') return 'Title';
  if (field === 'key') return 'Key';
  if (field === 'updatedAt') return 'Recently updated';
  return 'Due date';
}

/** Maps local view filters and context props onto the server's list query. */
export function buildListQuery(
  filters: WorkFilterState,
  context: WorkListContext,
  sort: WorkSort,
  userId: string,
): WorkItemListQuery {
  const query: WorkItemListQuery = { limit: WORK_PAGE_SIZE, sort: sortToParam(sort) };
  const q = filters.q.trim();
  if (q) query.q = q;

  if (context.mine) query.assigneeId = userId;
  else if (filters.assigneeId === '__none__') query.isUnassigned = true;
  else if (filters.assigneeId) query.assigneeId = filters.assigneeId;

  if (context.projectId) query.projectId = context.projectId;
  else if (filters.projectId === '__none__') query.isUnassignedToProject = true;
  else if (filters.projectId) query.projectId = filters.projectId;

  if (context.productId) query.productId = context.productId;
  else if (filters.productId) query.productId = filters.productId;

  if (context.teamId) query.teamId = context.teamId;
  else if (filters.teamId === '__none__') query.isUnassignedToTeam = true;
  else if (filters.teamId) query.teamId = filters.teamId;

  if (filters.typeKey) query.typeKey = filters.typeKey;
  if (filters.category === 'open') query.category = ['backlog', 'todo', 'in_progress', 'in_review'];
  else if (filters.category) query.category = filters.category;
  if (filters.priority) query.priority = filters.priority;
  if (filters.label.trim()) query.label = filters.label.trim();
  if (filters.dueFromOn) query.dueFromOn = filters.dueFromOn;
  if (filters.dueToOn) query.dueToOn = filters.dueToOn;
  if (filters.blocker === 'blocked') query.isBlocked = true;
  else if (filters.blocker === 'ready') query.isBlocked = false;
  if (filters.archive !== 'exclude') query.archive = filters.archive;
  return query;
}

export function hasActiveFilters(filters: WorkFilterState): boolean {
  return (
    filters.q.trim() !== '' ||
    filters.productId !== '' ||
    filters.projectId !== '' ||
    filters.teamId !== '' ||
    filters.assigneeId !== '' ||
    filters.typeKey !== '' ||
    filters.category !== '' ||
    filters.priority !== '' ||
    filters.label.trim() !== '' ||
    filters.dueFromOn !== '' ||
    filters.dueToOn !== '' ||
    filters.blocker !== '' ||
    filters.archive !== 'exclude'
  );
}

/** Counts only filters that are not fixed by the mounted context. */
export function activeFilterCount(filters: WorkFilterState, context: WorkListContext): number {
  let count = 0;
  if (filters.q.trim()) count += 1;
  if (filters.productId && !context.productId) count += 1;
  if (filters.projectId && !context.projectId) count += 1;
  if (filters.teamId && !context.teamId) count += 1;
  if (filters.assigneeId && !context.mine) count += 1;
  if (filters.typeKey) count += 1;
  if (filters.category) count += 1;
  if (filters.priority) count += 1;
  if (filters.label.trim()) count += 1;
  if (filters.dueFromOn) count += 1;
  if (filters.dueToOn) count += 1;
  if (filters.blocker) count += 1;
  if (filters.archive !== 'exclude') count += 1;
  return count;
}

export interface CreateDefaults {
  projectId?: string;
  productIds?: string[];
  teamId?: string;
  parentId?: string;
  assigneeId?: string | null;
  typeKey?: string;
  dueOn?: string;
  parentLabel?: string;
}
