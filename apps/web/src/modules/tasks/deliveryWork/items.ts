import type { TaskItem, Team, UserProfile } from '../../../types/achilles';
import type {
  ApprovalState,
  ItemMeta,
  ProjectDeliveryState,
  WorkItem,
} from './types';

export function asWorkItem(item: TaskItem): WorkItem {
  return item as WorkItem;
}

export function isItemArchived(item: TaskItem): boolean {
  return asWorkItem(item).archived === true;
}

export function isRawDone(item: TaskItem): boolean {
  return item.status === 'done' || Boolean(item.completed);
}

function isApprovalLabel(item: TaskItem): boolean {
  return Boolean(item.labels?.some((label) => label.toLowerCase() === 'approval'));
}

export function isApprovalTask(item: TaskItem, delivery: ProjectDeliveryState): boolean {
  return (
    Boolean(delivery.approvals[item.id]) ||
    delivery.itemMeta[item.id]?.role === 'approval' ||
    isApprovalLabel(item)
  );
}

export function getApproval(item: TaskItem, delivery: ProjectDeliveryState): ApprovalState | null {
  const stored = delivery.approvals[item.id];
  if (stored) return stored;
  if (!isApprovalTask(item, delivery)) return null;
  return {
    status: isRawDone(item) ? 'approved' : 'pending',
    version: 1,
    reason: '',
    revisionNote: '',
    history: [],
  };
}

export function isItemDone(item: TaskItem, delivery: ProjectDeliveryState): boolean {
  const approval = delivery.approvals[item.id] ?? (isApprovalTask(item, delivery) ? getApproval(item, delivery) : null);
  if (approval) return approval.status === 'approved';
  return isRawDone(item);
}

export function isItemActive(item: TaskItem): boolean {
  return !isItemArchived(item) && item.status !== 'declined';
}

export function publishDateOf(item: TaskItem, delivery: ProjectDeliveryState): string | undefined {
  return delivery.itemMeta[item.id]?.publishDate ?? asWorkItem(item).publishDate;
}

export function parentOf(item: TaskItem, allItems: TaskItem[]): TaskItem | undefined {
  const parentId = asWorkItem(item).parentId;
  if (!parentId) return undefined;
  return allItems.find((candidate) => candidate.id === parentId);
}

/** The denominator unit: non-Epic work whose parent is empty or an Epic. */
export function isDeliverable(item: TaskItem, allItems: TaskItem[]): boolean {
  if (item.issueType === 'epic') return false;
  if (!isItemActive(item)) return false;
  const parentId = asWorkItem(item).parentId;
  if (!parentId) return true;
  const parent = allItems.find((candidate) => candidate.id === parentId);
  return !parent || parent.issueType === 'epic';
}

export function projectItems(allItems: TaskItem[], projectId: string): TaskItem[] {
  const seen = new Set<string>();
  const out: TaskItem[] = [];
  for (const item of allItems) {
    if (item.projectId !== projectId || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

export function activeDeliverables(allItems: TaskItem[], projectId: string): TaskItem[] {
  const scoped = projectItems(allItems, projectId);
  return scoped.filter((item) => isDeliverable(item, scoped));
}

export function directChildrenOf(item: TaskItem, allItems: TaskItem[]): TaskItem[] {
  return allItems.filter(
    (candidate) => asWorkItem(candidate).parentId === item.id && isItemActive(candidate)
  );
}

export function dependenciesOf(
  item: TaskItem,
  allItems: TaskItem[],
  delivery: ProjectDeliveryState
): { ids: string[]; restricted: boolean } {
  const ids = new Set<string>(delivery.dependencies[item.id] ?? []);
  let restricted = false;
  if (item.blockedByKey) {
    const prerequisite = allItems.find((candidate) => candidate.key === item.blockedByKey);
    if (prerequisite) ids.add(prerequisite.id);
    else restricted = true;
  }
  return { ids: [...ids], restricted };
}

export function itemMetaOf(item: TaskItem, delivery: ProjectDeliveryState): ItemMeta | undefined {
  return delivery.itemMeta[item.id];
}

export function teamIdentity(
  item: TaskItem,
  delivery: ProjectDeliveryState,
  orgTeams: Team[] = []
): { key: string; label: string } {
  const meta = delivery.itemMeta[item.id];
  if (meta?.teamLabel) return { key: `label:${meta.teamLabel}`, label: meta.teamLabel };
  const teamId = meta?.teamId ?? asWorkItem(item).teamId;
  if (teamId) {
    const team = orgTeams.find((candidate) => candidate.id === teamId);
    return { key: `team:${teamId}`, label: team?.name ?? teamId };
  }
  return { key: 'unassigned', label: 'Unassigned' };
}

export function itemKeyLabel(item: TaskItem): string {
  return item.key ?? item.title;
}

export function isOpenOverdue(item: TaskItem, delivery: ProjectDeliveryState, today: string): boolean {
  const due = item.dueDate;
  return Boolean(due && !isItemDone(item, delivery) && isItemActive(item) && due < today);
}

export function findUser(users: UserProfile[], id?: string): UserProfile | undefined {
  if (!id) return undefined;
  return users.find((user) => user.id === id);
}

export function userName(users: UserProfile[], id?: string): string {
  return findUser(users, id)?.name ?? 'Unassigned';
}
