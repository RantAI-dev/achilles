import type { TaskItem, UserProfile } from '../../../types/achilles';
import { addCalendarDays, maxIso, todayOr } from './dates';
import { asWorkItem, isDeliverable, isItemActive, isItemDone } from './items';
import { WORKLOAD_HORIZON_DAYS } from './dates';
import type { ProjectDeliveryState, WorkItem } from './types';

export interface WorkloadGroup {
  userId: string | null;
  name: string;
  items: WorkItem[];
  overdue: WorkItem[];
  hours: number;
  estimatedCount: number;
  unestimatedCount: number;
}

export interface WorkloadSummary {
  groups: WorkloadGroup[];
  unassigned: WorkloadGroup;
  undated: WorkItem[];
  unassignedUndated: WorkItem[];
  horizonEnd: string;
}

function childrenByParent(items: TaskItem[]): Set<string> {
  const parents = new Set<string>();
  for (const item of items) {
    const parentId = asWorkItem(item).parentId;
    if (parentId) parents.add(parentId);
  }
  return parents;
}

export function isLeaf(item: TaskItem, allItems: TaskItem[]): boolean {
  if (item.issueType === 'epic') return false;
  const parents = childrenByParent(allItems);
  return !parents.has(item.id);
}

export function openLeafItems(
  allItems: TaskItem[],
  deliveryLookup: (projectId: string) => ProjectDeliveryState,
  archivedProjectIds: Set<string>
): WorkItem[] {
  const seen = new Set<string>();
  const out: WorkItem[] = [];
  for (const item of allItems) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    if (!isLeaf(item, allItems)) continue;
    if (!isItemActive(item)) continue;
    if (item.projectId && archivedProjectIds.has(item.projectId)) continue;
    const delivery = item.projectId ? deliveryLookup(item.projectId) : undefined;
    if (delivery ? isItemDone(item, delivery) : item.status === 'done' || item.completed) continue;
    out.push(item as WorkItem);
  }
  return out;
}

export function computeWorkload(
  allItems: TaskItem[],
  users: UserProfile[],
  archivedProjectIds: Set<string>,
  deliveryLookup: (projectId: string) => ProjectDeliveryState,
  todayInput?: string
): WorkloadSummary {
  const today = todayOr(todayInput);
  const horizonEnd = addCalendarDays(today, WORKLOAD_HORIZON_DAYS);
  const open = openLeafItems(allItems, deliveryLookup, archivedProjectIds);
  const dated = open.filter((item) => item.dueDate && item.dueDate <= horizonEnd);
  const undated = open.filter((item) => !item.dueDate);
  const assigneeIds = new Set(users.map((user) => user.id));

  const makeGroup = (userId: string | null, name: string, items: WorkItem[]): WorkloadGroup => {
    let hours = 0;
    let estimatedCount = 0;
    let unestimatedCount = 0;
    for (const item of items) {
      const estimate = item.estimateHours;
      if (typeof estimate === 'number' && Number.isFinite(estimate) && estimate > 0) {
        hours += estimate;
        estimatedCount += 1;
      } else {
        unestimatedCount += 1;
      }
    }
    return {
      userId,
      name,
      items,
      overdue: items.filter((item) => Boolean(item.dueDate && item.dueDate < today)),
      hours: Math.round(hours * 100) / 100,
      estimatedCount,
      unestimatedCount,
    };
  };

  const groups: WorkloadGroup[] = users.map((user) =>
    makeGroup(
      user.id,
      user.name,
      dated.filter((item) => item.assigneeId === user.id)
    )
  );
  const unassignedItems = dated.filter(
    (item) => !item.assigneeId || !assigneeIds.has(item.assigneeId)
  );
  const unassigned = makeGroup(null, 'Unassigned', unassignedItems);
  const undatedAssigned = undated.filter(
    (item) => item.assigneeId && assigneeIds.has(item.assigneeId)
  );
  const unassignedUndated = undated.filter(
    (item) => !item.assigneeId || !assigneeIds.has(item.assigneeId)
  );

  return {
    groups: groups.filter((group) => group.items.length > 0),
    unassigned,
    undated: undatedAssigned,
    unassignedUndated,
    horizonEnd,
  };
}

export interface ObjectiveRow {
  key: `product:${string}`;
  name: string;
  archived: boolean;
  projectIds: string[];
  done: number;
  total: number;
  pct: number;
}

export function computeObjectives(
  contexts: ReadonlyArray<{ key: string; name: string; archived: boolean }>,
  productProjects: (key: `product:${string}`) => string[],
  visibleProjectIds: string[],
  allItems: TaskItem[],
  deliveryLookup: (projectId: string) => ProjectDeliveryState
): ObjectiveRow[] {
  const visible = new Set(visibleProjectIds);
  const seen = new Set<string>();
  const rows: ObjectiveRow[] = [];
  for (const context of contexts) {
    if (!context.key.startsWith('product:') || seen.has(context.key)) continue;
    seen.add(context.key);
    const key = context.key as `product:${string}`;
    const projectIds = [...new Set(productProjects(key))].filter((id) => visible.has(id));
    const seenItems = new Set<string>();
    let done = 0;
    let total = 0;
    for (const projectId of projectIds) {
      const delivery = deliveryLookup(projectId);
      for (const item of allItems) {
        if (item.projectId !== projectId || seenItems.has(item.id)) continue;
        if (!isDeliverable(item, allItems)) continue;
        seenItems.add(item.id);
        total += 1;
        if (isItemDone(item, delivery)) done += 1;
      }
    }
    rows.push({
      key,
      name: context.name,
      archived: context.archived,
      projectIds,
      done,
      total,
      pct: total ? Math.round((done / total) * 100) : 0,
    });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

export function latestDate(...dates: Array<string | undefined>): string | null {
  return maxIso(...dates);
}
