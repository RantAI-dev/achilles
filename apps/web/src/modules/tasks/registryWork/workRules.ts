import type { TaskItem, TaskProject, TaskStatus, Team, UserProfile } from '../../../types/achilles';
import { canViewProject, isOrgAdmin } from '../../../lib/permissions';
import { formatTaskDueDate, isIsoDate } from '../../../lib/taskDates';
import { pendingPrerequisite, workChangeError, workParent } from '../../../lib/workHierarchy';
import type { ContextKey, WorkTeams } from '../workTeams/contract';
import type {
  ColumnPrefs,
  CreateDraft,
  CustomWorkType,
  SavedView,
  WorkFilters,
} from './types';
import { DEFAULT_COLUMNS, DEFAULT_FILTERS } from './types';
import {
  applyTypePatch,
  flowFor,
  isApproval,
  isBug,
  isContent,
  isEpic,
  isProposal,
  kindOf,
  stageIndex,
  stageLabel,
  typeInfo,
} from './workflow';

type TaskExtras = TaskItem & {
  archived?: boolean;
  featureId?: string;
  featureIds?: string[];
  features?: string[];
  productIds?: string[];
  products?: string[];
  directProducts?: string[];
  targetDate?: string;
};

export interface FilterLookups {
  projects: TaskProject[];
  teams: Team[];
  users: UserProfile[];
  customTypes: CustomWorkType[];
  surface: Pick<WorkTeams, 'contexts' | 'focus'>;
  inContext: (task: TaskItem, key: ContextKey) => boolean;
}

export function uniqueItems(items: TaskItem[]): TaskItem[] {
  const seen = new Set<string>();
  const rows: TaskItem[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    rows.push(item);
  }
  return rows;
}

export function ensureItemIncluded(item: TaskItem, items: TaskItem[]): TaskItem[] {
  return items.some((row) => row.id === item.id) ? items : [...items, item];
}

export function projectOf(task: Pick<TaskItem, 'projectId'>, projects: TaskProject[]): TaskProject | undefined {
  return task.projectId ? projects.find((project) => project.id === task.projectId) : undefined;
}

export function isTaskArchived(task: TaskItem, projects: TaskProject[]): boolean {
  if ((task as TaskExtras).archived === true) return true;
  return projectOf(task, projects)?.status === 'archived';
}

export function teamNameOf(teamId: string | undefined, teams: Team[]): string {
  if (!teamId) return 'No team';
  return teams.find((team) => team.id === teamId)?.name ?? teamId;
}

export function userNameOf(
  userId: string | undefined,
  users: UserProfile[],
  fallback?: (id: string) => UserProfile,
): string {
  if (!userId) return 'Unassigned';
  const found = users.find((user) => user.id === userId);
  if (found) return found.name;
  return fallback?.(userId)?.name ?? userId;
}

export function childrenOf(item: TaskItem, items: TaskItem[]): TaskItem[] {
  return items.filter((row) => workParent(row) === item.id);
}

export function parentOf(item: TaskItem, items: TaskItem[]): TaskItem | undefined {
  const parentId = workParent(item);
  return parentId ? items.find((row) => row.id === parentId) : undefined;
}

export function prerequisitesOf(item: TaskItem, items: TaskItem[]): TaskItem[] {
  if (!item.blockedByKey) return [];
  return items.filter((row) => row.key === item.blockedByKey && row.issueType !== 'epic');
}

export function isBlocked(item: TaskItem, items: TaskItem[]): boolean {
  return waitingOnDependency(item, items) || childrenOf(item, items).some(pendingPrerequisite);
}

export function waitingOnDependency(item: TaskItem, items: TaskItem[]): boolean {
  if (!item.blockedByKey) return false;
  const dep = items.find((row) => row.key === item.blockedByKey);
  if (!dep) return true;
  if (dep.issueType === 'epic') return false;
  return pendingPrerequisite(dep);
}

export function consumersOf(item: TaskItem, items: TaskItem[]): TaskItem[] {
  if (!item.key) return [];
  return items.filter((row) => row.blockedByKey === item.key);
}

export function isOpenWork(item: TaskItem): boolean {
  return !isEpic(item) && !item.completed && item.status !== 'done' && item.status !== 'declined';
}

export function depthOf(item: TaskItem, items: TaskItem[]): number {
  const byId = new Map(items.map((row) => [row.id, row]));
  const seen = new Set<string>();
  let depth = 0;
  let parentId = workParent(item);
  while (parentId && !seen.has(parentId) && depth < 20) {
    seen.add(parentId);
    depth += 1;
    const parent = byId.get(parentId);
    parentId = parent ? workParent(parent) : undefined;
  }
  return depth;
}

export function subtreeHeight(item: TaskItem, items: TaskItem[]): number {
  const byParent = new Map<string, TaskItem[]>();
  for (const row of items) {
    const parent = workParent(row);
    if (!parent) continue;
    byParent.set(parent, [...(byParent.get(parent) ?? []), row]);
  }
  const walk = (id: string, seen: Set<string>): number => {
    if (seen.has(id)) return 0;
    const next = new Set(seen).add(id);
    return Math.max(0, ...(byParent.get(id) ?? []).map((child) => 1 + walk(child.id, next)));
  };
  return walk(item.id, new Set());
}

export function readinessOf(item: TaskItem, items: TaskItem[]): string {
  const openChildren = childrenOf(item, items).filter(pendingPrerequisite).length;
  const blocked = waitingOnDependency(item, items);
  if (blocked) {
    const openCount = openChildren ? ` · ${openChildren} open child${openChildren === 1 ? '' : 'ren'}` : '';
    return `Blocked by ${item.blockedByKey}${openCount}`;
  }
  if (openChildren) return `${openChildren} open child${openChildren === 1 ? '' : 'ren'}`;
  return item.completed || item.status === 'done' ? 'Done' : 'Ready';
}

export function progressOf(item: TaskItem, items: TaskItem[]): { done: number; total: number } {
  const children = childrenOf(item, items);
  return {
    done: children.filter((child) => child.completed || child.status === 'done').length,
    total: children.length,
  };
}

export function parentCycleError(item: TaskItem, parentId: string, items: TaskItem[]): string | null {
  if (parentId === item.id) return 'This would create a circular dependency.';
  const byId = new Map(items.map((row) => [row.id, row]));
  const seen = new Set<string>();
  let currentId: string | undefined = parentId;
  while (currentId && !seen.has(currentId)) {
    if (currentId === item.id) return 'This would create a circular dependency.';
    seen.add(currentId);
    const row = byId.get(currentId);
    currentId = row ? workParent(row) : undefined;
  }
  return null;
}

export function parentCandidates(item: TaskItem, items: TaskItem[], projects: TaskProject[]): TaskItem[] {
  if (isEpic(item)) return [];
  const all = ensureItemIncluded(item, items);
  return all.filter((candidate) => {
    if (candidate.id === item.id) return false;
    if (parentCycleError(item, candidate.id, all)) return false;
    if ((candidate.projectId ?? '') !== (item.projectId ?? '')) return false;
    if (candidate.workType === 'Approval') return false;
    if (candidate.completed && candidate.issueType !== 'epic') return false;
    if (isTaskArchived(candidate, projects)) return false;
    return workChangeError(all, item, { parentId: candidate.id }) === null;
  });
}

export function blockerCandidates(item: TaskItem, items: TaskItem[]): TaskItem[] {
  const all = ensureItemIncluded(item, items);
  return all.filter((candidate) => {
    if (candidate.id === item.id || !candidate.key) return false;
    if (candidate.issueType === 'epic') return false;
    return workChangeError(all, item, { blockedByKey: candidate.key }) === null;
  });
}

export function canHaveChildren(item: TaskItem, items: TaskItem[]): boolean {
  if (item.workType === 'Approval' || isApproval(item)) return false;
  if (depthOf(item, items) >= 2) return false;
  if (item.completed && !isEpic(item)) return false;
  return true;
}

export function canEditTask(
  task: TaskItem,
  projects: TaskProject[],
  actor: UserProfile,
  orgTeams: Team[],
): boolean {
  if (task.projectId) {
    const project = projects.find((row) => row.id === task.projectId);
    if (!project || project.status === 'archived' || !canViewProject(actor, project, orgTeams)) return false;
    if (actor.orgRole === 'guest') return task.assigneeId === actor.id;
    return true;
  }
  if (task.status === 'triage') return actor.orgRole !== 'guest';
  return task.assigneeId === actor.id || task.reporterId === actor.id || isOrgAdmin(actor);
}

export function featureIdsOf(task: TaskItem): string[] {
  const extra = task as TaskExtras;
  if (extra.featureId) return [extra.featureId];
  return [...(extra.featureIds ?? []), ...(extra.features ?? [])];
}

export function productIdsOf(task: TaskItem): string[] {
  const extra = task as TaskExtras;
  return [...(extra.productIds ?? []), ...(extra.products ?? []), ...(extra.directProducts ?? [])];
}

export function productContextsOf(lookups: Pick<FilterLookups, 'surface'>) {
  return lookups.surface.contexts.filter((context) => context.key.startsWith('product:'));
}

export function matchesProduct(task: TaskItem, product: string, lookups: FilterLookups): boolean {
  if (!product) return true;
  if (product === '__none__') {
    if (productIdsOf(task).length > 0) return false;
    return !productContextsOf(lookups).some((context) => lookups.inContext(task, context.key));
  }
  if (productIdsOf(task).includes(product) || productIdsOf(task).includes(product.replace(/^product:/, ''))) return true;
  return lookups.inContext(task, product as ContextKey);
}

export function matchesFilters(task: TaskItem, filters: WorkFilters, items: TaskItem[], lookups: FilterLookups): boolean {
  if (lookups.surface.focus && !lookups.inContext(task, lookups.surface.focus)) return false;
  const archived = isTaskArchived(task, lookups.projects);
  if (filters.archive === 'hide' && archived) return false;
  if (filters.archive === 'only' && !archived) return false;
  const query = filters.q.trim().toLowerCase();
  if (query) {
    const haystack = [task.key ?? '', task.title, task.notes ?? '', ...(task.labels ?? [])].join(' ').toLowerCase();
    if (!haystack.includes(query)) return false;
  }
  if (!matchesProduct(task, filters.product, lookups)) return false;
  if (filters.feature && !featureIdsOf(task).includes(filters.feature)) return false;
  if (filters.project) {
    if (filters.project === '__none__' ? !!task.projectId : task.projectId !== filters.project) return false;
  }
  if (filters.team) {
    if (filters.team === '__none__' ? !!task.teamId : task.teamId !== filters.team) return false;
  }
  if (filters.assignee && task.assigneeId !== filters.assignee) return false;
  if (filters.type && kindOf(task) !== filters.type) return false;
  if (filters.status) {
    if (filters.status === 'open') {
      if (!isOpenWork(task)) return false;
    } else if (filters.status === 'blocked') {
      if (!isBlocked(task, items)) return false;
    } else if (task.status !== filters.status) return false;
  }
  if (filters.priority && task.priority !== filters.priority) return false;
  if (filters.sprint) {
    if (filters.sprint === '__none__' ? !!task.sprintId : task.sprintId !== filters.sprint) return false;
  }
  if (filters.source && task.sourceType !== filters.source) return false;
  if (filters.label && !(task.labels ?? []).some((label) => label.toLowerCase() === filters.label.toLowerCase())) {
    return false;
  }
  if (filters.dueFrom && (!task.dueDate || task.dueDate < filters.dueFrom)) return false;
  if (filters.dueTo && (!task.dueDate || task.dueDate > filters.dueTo)) return false;
  if (filters.blocker === 'blocked' && !isBlocked(task, items)) return false;
  if (filters.blocker === 'ready' && isBlocked(task, items)) return false;
  return true;
}

export function filterItems(items: TaskItem[], filters: WorkFilters, lookups: FilterLookups): TaskItem[] {
  return items.filter((task) => matchesFilters(task, filters, items, lookups));
}

const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

export function sortItems(items: TaskItem[], sort: string): TaskItem[] {
  const byKey = (a: TaskItem, b: TaskItem) =>
    (a.key ?? a.id).localeCompare(b.key ?? b.id, undefined, { numeric: true });
  return [...items].sort((a, b) => {
    if (sort === 'Priority') {
      return (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) || byKey(a, b);
    }
    if (sort === 'Title') return a.title.localeCompare(b.title) || byKey(a, b);
    if (sort === 'Key') return byKey(a, b);
    const da = a.dueDate || '9999-12-31';
    const db = b.dueDate || '9999-12-31';
    return da.localeCompare(db) || (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) || byKey(a, b);
  });
}

export interface WorkGroup {
  key: string;
  label: string;
  items: TaskItem[];
}

export function groupItems(items: TaskItem[], group: string, lookups: Pick<FilterLookups, 'projects' | 'teams' | 'users' | 'customTypes'>): WorkGroup[] {
  if (!group) return [{ key: '', label: '', items }];
  const labelOf = (task: TaskItem): string => {
    if (group === 'Project') return projectOf(task, lookups.projects)?.name ?? 'No project';
    if (group === 'Team') return teamNameOf(task.teamId, lookups.teams);
    if (group === 'Assignee') return userNameOf(task.assigneeId, lookups.users);
    if (group === 'Type') return kindOf(task);
    if (group === 'Status') return stageLabel(task, lookups.customTypes);
    return '';
  };
  const groups = new Map<string, TaskItem[]>();
  for (const task of items) {
    const label = labelOf(task);
    groups.set(label, [...(groups.get(label) ?? []), task]);
  }
  return [...groups.entries()].map(([label, rows]) => ({ key: label, label, items: rows }));
}

export function activeFilterCaptions(filters: WorkFilters, lookups: FilterLookups): { key: string; caption: string }[] {
  const out: { key: string; caption: string }[] = [];
  const add = (key: keyof WorkFilters, caption: string) => out.push({ key, caption });
  if (filters.product) {
    const ctx = lookups.surface.contexts.find((c) => c.key === filters.product);
    add('product', filters.product === '__none__' ? 'No product' : `Product: ${ctx?.name ?? filters.product}`);
  }
  if (filters.feature) add('feature', `Feature: ${filters.feature}`);
  if (filters.project) {
    add('project', filters.project === '__none__' ? 'No project' : `Project: ${projectOf({ projectId: filters.project }, lookups.projects)?.name ?? filters.project}`);
  }
  if (filters.team) add('team', filters.team === '__none__' ? 'No team' : `Team: ${teamNameOf(filters.team, lookups.teams)}`);
  if (filters.assignee) add('assignee', `Assignee: ${userNameOf(filters.assignee, lookups.users)}`);
  if (filters.type) add('type', `Type: ${filters.type}`);
  if (filters.status) {
    const labels: Record<string, string> = {
      open: 'Open',
      blocked: 'Blocked',
      triage: 'Triage',
      backlog: 'Backlog',
      todo: 'To do',
      in_progress: 'In progress',
      in_review: 'In review',
      done: 'Done',
      declined: 'Declined',
    };
    add('status', `Status: ${labels[filters.status] ?? filters.status}`);
  }
  if (filters.priority) add('priority', `Priority: ${filters.priority[0]?.toUpperCase()}${filters.priority.slice(1)}`);
  if (filters.sprint) add('sprint', filters.sprint === '__none__' ? 'Sprint: Backlog' : `Sprint: ${filters.sprint}`);
  if (filters.archive !== 'hide') add('archive', filters.archive === 'only' ? 'Archived only' : 'Include archived');
  if (filters.source) add('source', `Source: ${filters.source}`);
  if (filters.label) add('label', `Label: ${filters.label}`);
  if (filters.dueFrom) add('dueFrom', `Due from ${filters.dueFrom}`);
  if (filters.dueTo) add('dueTo', `Due to ${filters.dueTo}`);
  if (filters.blocker) add('blocker', filters.blocker === 'blocked' ? 'Has blocker' : 'No blocker');
  return out;
}

export function hasActiveFilters(filters: WorkFilters): boolean {
  return (
    JSON.stringify({ ...filters, archive: 'hide' }) !== JSON.stringify({ ...DEFAULT_FILTERS, archive: 'hide' }) ||
    filters.archive !== 'hide'
  );
}

export function infoForDraft(draft: CreateDraft, customTypes: CustomWorkType[]) {
  return typeInfo(draft.typeName, customTypes);
}

export function draftToTempTask(draft: CreateDraft, customTypes: CustomWorkType[]): TaskItem {
  const info = typeInfo(draft.typeName, customTypes);
  const typePatch = applyTypePatch(draft.typeName, customTypes);
  return {
    id: '__draft__',
    key: 'DRAFT-1',
    title: draft.title.trim(),
    issueType: typePatch.issueType ?? info.issueType,
    workType: typePatch.workType,
    completed: false,
    status: draft.status,
    dueDate: draft.dueDate,
    startDate: draft.startDate,
    bucket: 'upcoming',
    priority: draft.priority,
    parentId: draft.parentId || undefined,
    projectId: draft.projectId || undefined,
    assigneeId: draft.assigneeId,
    reporterId: draft.assigneeId,
    sourceType: 'personal',
    sourceLabel: 'Personal To-Do',
    sourceModule: 'tasks',
  };
}

export function validateCreateDraft(
  draft: CreateDraft,
  items: TaskItem[],
  projects: TaskProject[],
  customTypes: CustomWorkType[],
): string | null {
  const title = draft.title.trim();
  if (!title || title.length > 160) return 'Use a title of 1 to 160 characters.';
  const type = typeInfo(draft.typeName, customTypes);
  if (draft.projectId) {
    const project = projects.find((p) => p.id === draft.projectId);
    if (!project || project.status === 'archived') return 'Choose an active project you can access.';
  }
  if (draft.startDate && draft.dueDate && draft.startDate > draft.dueDate) {
    return 'Start date must be on or before the due date.';
  }
  if (draft.parentId) {
    if (type.issueType === 'epic') return 'An epic must stay at the top level.';
    const temp = draftToTempTask(draft, customTypes);
    const issue = workChangeError([...items, temp], temp, { parentId: draft.parentId, title });
    if (issue) return issue;
  }
  if (isBug({ issueType: type.issueType, workType: type.workType })) {
    if (!draft.environment.trim()) return 'Add an environment for this bug.';
    if (!draft.severity.trim()) return 'Choose a severity for this bug.';
  }
  if (isContent({ issueType: type.issueType, workType: type.workType })) {
    if (!draft.channel.trim()) return 'Add a channel for this content.';
    if (!draft.publishDate) return 'Choose a publication date.';
  }
  if (isProposal({ issueType: type.issueType, workType: type.workType })) {
    if (!draft.account.trim()) return 'Add an account for this proposal.';
    const seats = Number(draft.seats);
    if (!Number.isInteger(seats) || seats <= 0) return 'Enter a positive number of seats.';
  }
  if (type.custom?.field) {
    const { label, type: fieldType } = type.custom.field;
    const value = draft.customValue.trim();
    if (!value) return `Enter ${label}.`;
    if (fieldType === 'number' && !Number.isFinite(Number(value))) return `Enter a valid number for ${label}.`;
    if (fieldType === 'date' && !isIsoDate(value)) return `Enter a valid date for ${label}.`;
  }
  return null;
}

export interface BulkPatch {
  assigneeId?: string;
  priority?: TaskItem['priority'];
}

export function precheckBulk(
  ids: string[],
  patch: BulkPatch,
  items: TaskItem[],
  projects: TaskProject[],
  canEdit: (task: TaskItem) => boolean,
): string | null {
  if (!ids.length) return 'Select at least one work item.';
  if (ids.length > 100) return 'Bulk edit supports up to 100 items at a time.';
  if (!patch.assigneeId && !patch.priority) return 'Choose an assignee or priority to change.';
  const tasks: TaskItem[] = [];
  for (const id of ids) {
    const task = items.find((row) => row.id === id);
    if (!task) return 'Some selected work is no longer available.';
    if (isTaskArchived(task, projects)) return 'Archived work is read-only.';
    if (!canEdit(task)) return 'You do not have permission to change some selected items.';
    tasks.push(task);
  }
  for (const task of tasks) {
    const error = workChangeError(items, task, patch);
    if (error) return `Cannot update ${task.key ?? task.title}: ${error}`;
  }
  return null;
}

export interface WorkOption {
  value: string;
  label: string;
}

export function projectOptions(projects: TaskProject[]): WorkOption[] {
  return [
    { value: '__none__', label: 'No project' },
    ...projects
      .filter((project) => project.status !== 'archived')
      .map((project) => ({ value: project.id, label: project.name })),
  ];
}

export function teamOptions(teams: Team[]): WorkOption[] {
  return [
    { value: '__none__', label: 'No team' },
    ...teams.map((team) => ({ value: team.id, label: team.name })),
  ];
}

export function userOptions(users: UserProfile[]): WorkOption[] {
  return users.map((user) => ({ value: user.id, label: user.name }));
}

export function statusOptions(customTypes: CustomWorkType[]): WorkOption[] {
  const rows: WorkOption[] = [
    { value: 'todo', label: 'To do' },
    { value: 'in_progress', label: 'In progress' },
    { value: 'in_review', label: 'In review' },
    { value: 'done', label: 'Done' },
    { value: 'backlog', label: 'Backlog' },
  ];
  void customTypes;
  return rows;
}

export function featureOptions(items: TaskItem[]): WorkOption[] {
  const ids = new Set<string>();
  for (const item of items) for (const id of featureIdsOf(item)) ids.add(id);
  return [...ids].map((id) => ({ value: id, label: id }));
}

export function labelOptions(items: TaskItem[]): WorkOption[] {
  const labels = new Set<string>();
  for (const item of items) for (const label of item.labels ?? []) labels.add(label);
  return [...labels].sort((a, b) => a.localeCompare(b)).map((label) => ({ value: label, label }));
}

export function sourceOptions(): WorkOption[] {
  return ['personal', 'chat', 'meetings', 'docs', 'base', 'mail'].map((value) => ({
    value,
    label: value === 'base' ? 'Base' : value[0].toUpperCase() + value.slice(1),
  }));
}

export function formatDue(task: TaskItem): string {
  return task.dueDate ? formatTaskDueDate(task.dueDate, { completed: task.completed, status: task.status }) : '—';
}

export function createSavedView(
  views: SavedView[],
  ownerId: string,
  activeSaved: string,
  name: string,
  data: Omit<SavedView, 'id' | 'ownerId' | 'name'>,
): { views: SavedView[]; id: string; error: string | null } {
  const trimmed = name.trim();
  if (!trimmed) return { views, id: activeSaved, error: 'Enter a name for this view.' };
  const found = views.find((view) => view.ownerId === ownerId && view.name.toLowerCase() === trimmed.toLowerCase());
  if (found && found.id !== activeSaved) return { views, id: activeSaved, error: 'Use a unique name.' };
  if (found) {
    const next = views.map((view) => (view.id === found.id ? { ...view, name: trimmed, ...data } : view));
    return { views: next, id: found.id, error: null };
  }
  const id = `view-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  return { views: [...views, { id, ownerId, name: trimmed, ...data }], id, error: null };
}

export function columnsToToggleList(): { key: keyof ColumnPrefs; label: string }[] {
  return [
    { key: 'start', label: 'Start date' },
    { key: 'priority', label: 'Priority' },
    { key: 'points', label: 'Points' },
    { key: 'labels', label: 'Labels' },
    { key: 'source', label: 'Source' },
    { key: 'customFields', label: 'Custom fields' },
  ];
}

export function defaultColumns(): ColumnPrefs {
  return { ...DEFAULT_COLUMNS };
}

export function cloneFilters(filters: WorkFilters): WorkFilters {
  return { ...filters };
}

export function stageOptionsFor(item: TaskItem, customTypes: CustomWorkType[]): WorkOption[] {
  return flowFor(item, customTypes).map((label, index) => ({
    value: String(index),
    label,
  })) as WorkOption[];
}

export function stageIndexForStatus(status: TaskStatus): number {
  return stageIndex(status);
}
