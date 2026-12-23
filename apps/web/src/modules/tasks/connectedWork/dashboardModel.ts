import type { TaskItem, TaskProject } from '../../../types/achilles';
import type { ContextKey } from '../workTeams/contract';
import { isArchivedProjectItem, isBlocked, isDone, isEpic } from './itemRules';
import type { DashboardGroupBy, DashboardScope } from './types';

export const DASHBOARD_STATUS_LABELS: Record<string, string> = {
  triage: 'In Triage',
  backlog: 'Backlog',
  todo: 'To Do',
  in_progress: 'In Progress',
  in_review: 'In Review',
  done: 'Done',
  declined: 'Declined',
};

export interface DashboardInput {
  /** Visible rows only; no focus applied. */
  items: readonly TaskItem[];
  projects: readonly TaskProject[];
  context: ContextKey;
  inContext: (task: TaskItem, key: ContextKey) => boolean;
  scope: DashboardScope;
  groupBy: DashboardGroupBy;
  teamName?: (teamId: string | undefined) => string;
  projectName?: (projectId: string | undefined) => string;
}

export interface DashboardGroup {
  key: string;
  count: number;
  items: TaskItem[];
}

export interface DashboardResult {
  rows: TaskItem[];
  stats: { total: number; open: number; blocked: number; done: number };
  groups: DashboardGroup[];
}

/**
 * Read-only Work rows for a dashboard (A08): in-context visible items only, Epics and archived
 * projects excluded, every other item counted once by id. Open includes blocked; Done is final.
 */
export function dashboardRows(input: {
  items: readonly TaskItem[];
  projects: readonly TaskProject[];
  context: ContextKey;
  inContext: (task: TaskItem, key: ContextKey) => boolean;
  scope: DashboardScope;
}): TaskItem[] {
  const seen = new Set<string>();
  const rows: TaskItem[] = [];
  for (const item of input.items) {
    if (seen.has(item.id)) continue;
    if (isEpic(item) || isArchivedProjectItem(item, input.projects)) continue;
    if (!input.inContext(item, input.context)) continue;
    seen.add(item.id);
    if (input.scope === 'open' && isDone(item)) continue;
    rows.push(item);
  }
  return rows;
}

function groupKeyOf(
  item: TaskItem,
  groupBy: DashboardGroupBy,
  input: DashboardInput
): string {
  if (groupBy === 'status') return DASHBOARD_STATUS_LABELS[item.status] ?? item.status;
  if (groupBy === 'team') {
    if (!item.teamId) return 'No team';
    return input.teamName?.(item.teamId) ?? item.teamId;
  }
  if (!item.projectId) return 'No project';
  if (input.projectName) return input.projectName(item.projectId);
  return input.projects.find((project) => project.id === item.projectId)?.name ?? item.projectId;
}

export function buildDashboard(input: DashboardInput): DashboardResult {
  const rows = dashboardRows(input);
  const done = rows.filter(isDone).length;
  const openRows = rows.filter((item) => !isDone(item));
  const blocked = openRows.filter((item) => isBlocked(item, input.items)).length;
  const grouped = new Map<string, TaskItem[]>();
  for (const item of rows) {
    const key = groupKeyOf(item, input.groupBy, input);
    const bucket = grouped.get(key);
    if (bucket) bucket.push(item);
    else grouped.set(key, [item]);
  }
  const groups = [...grouped.entries()]
    .map(([key, items]) => ({ key, count: items.length, items }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  return {
    rows,
    stats: { total: rows.length, open: openRows.length, blocked, done },
    groups,
  };
}
