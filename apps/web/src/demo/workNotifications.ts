// Demo Work notification source (`source: "work"`): assignments, comment mentions, comments,
// status transitions, bulk-edit assignment batching, and `item_read` visibility checks
// (docs/notifications.md, crates/achilles-server/src/notifications/work_source.rs).
import { checkLocalDemoWorkVisibility } from '../lib/demoWorkVisibility';
import type { NotificationDraft, NotificationRecord } from './notificationsStore';
import type { DemoStore } from './store';
import { canUserReadItem } from './work/items/access';
import type { Schema, WorkItem } from './work/state';

const CATEGORY_LABELS: Record<string, string> = {
  triage: 'Triage',
  backlog: 'Backlog',
  todo: 'To do',
  in_progress: 'In progress',
  in_review: 'In review',
  done: 'Done',
  declined: 'Declined',
};

function canRecipientReadItem(store: DemoStore, orgId: string, itemId: string, userId: string): boolean {
  const user = store.users.get(userId);
  const membership = store.findMembership(orgId, userId);
  if (!user || user.status !== 'active' || !membership || membership.deactivatedAt !== null) {
    return false;
  }
  const state = store.work.get(orgId);
  const item = state?.items.get(itemId);
  if (state && item) {
    return canUserReadItem(store, state, orgId, item, userId, membership.role);
  }
  return checkLocalDemoWorkVisibility(itemId, userId) ?? false;
}

/** Evaluates `work` target visibility for list rendering and unread counts. */
export function isWorkTargetVisible(
  store: DemoStore,
  row: NotificationRecord,
  orgId: string,
  userId: string,
): boolean {
  if (row.target.type !== 'work_item' || row.target.parentId !== null) return false;
  return canRecipientReadItem(store, orgId, row.target.id, userId);
}

function ingestVisible(store: DemoStore, draft: NotificationDraft): void {
  if (!canRecipientReadItem(store, draft.recipientOrgId, draft.target.id, draft.recipientUserId)) {
    return;
  }
  store.notifications.ingestDraft(store, draft);
}

function subscribersOf(item: WorkItem): string[] {
  const set = new Set<string>();
  if (typeof item.assigneeId === 'string') set.add(item.assigneeId);
  set.add(item.reporterId);
  for (const watcherId of item.watcherIds) set.add(watcherId);
  return [...set].sort();
}

export function notifyWorkAssigned(
  store: DemoStore,
  orgId: string,
  actorId: string,
  item: WorkItem,
): void {
  const assigneeId = item.assigneeId ?? null;
  if (assigneeId === null || assigneeId === actorId || item.isArchived) return;
  ingestVisible(store, {
    recipientOrgId: orgId,
    recipientUserId: assigneeId,
    kind: 'work_assigned',
    source: 'work',
    actorId,
    target: { type: 'work_item', id: item.id, parentId: null },
    preview: `${item.key} ${item.title}`,
    groupKey: `assigned:${item.id}`,
    groupSeq: item.version,
    once: false,
  });
}

/**
 * Bulk edit rule: one bulk edit that assigns several items to the same person gives that person
 * ONE `work_assigned` notification whose target is the first item of the request really assigned
 * to them, with preview `{KEY} {title} and {N} more` (or `{KEY} {title}` when only one item).
 * Items archived by the same change send nothing.
 */
export function notifyWorkBulkAssigned(
  store: DemoStore,
  orgId: string,
  actorId: string,
  assignedItemsInRequestOrder: readonly WorkItem[],
): void {
  const byRecipient = new Map<string, WorkItem[]>();
  for (const item of assignedItemsInRequestOrder) {
    const assigneeId = item.assigneeId ?? null;
    if (item.isArchived || assigneeId === null || assigneeId === actorId) continue;
    if (!canRecipientReadItem(store, orgId, item.id, assigneeId)) continue;
    const list = byRecipient.get(assigneeId) ?? [];
    list.push(item);
    byRecipient.set(assigneeId, list);
  }
  for (const [recipientUserId, items] of byRecipient) {
    const first = items[0];
    if (!first) continue;
    const preview =
      items.length === 1
        ? `${first.key} ${first.title}`
        : `${first.key} ${first.title} and ${items.length - 1} more`;
    store.notifications.ingestDraft(store, {
      recipientOrgId: orgId,
      recipientUserId,
      kind: 'work_assigned',
      source: 'work',
      actorId,
      target: { type: 'work_item', id: first.id, parentId: null },
      preview,
      groupKey: `assigned:${first.id}`,
      groupSeq: first.version,
      once: false,
    });
  }
}

export function notifyWorkCommented(
  store: DemoStore,
  orgId: string,
  actorId: string,
  item: WorkItem,
  comment: Schema['WorkComment'],
  commentSeq: number,
): void {
  const preview = `${item.key}: ${comment.body}`;
  const mentioned = new Set(comment.mentionIds);

  for (const userId of comment.mentionIds) {
    if (userId === actorId) continue;
    ingestVisible(store, {
      recipientOrgId: orgId,
      recipientUserId: userId,
      kind: 'work_mention',
      source: 'work',
      actorId,
      target: { type: 'work_item', id: item.id, parentId: null },
      preview,
      groupKey: `mention:${comment.id}`,
      groupSeq: null,
      once: true,
    });
  }

  for (const userId of subscribersOf(item)) {
    if (userId === actorId || mentioned.has(userId)) continue;
    ingestVisible(store, {
      recipientOrgId: orgId,
      recipientUserId: userId,
      kind: 'work_comment',
      source: 'work',
      actorId,
      target: { type: 'work_item', id: item.id, parentId: null },
      preview,
      groupKey: `comment:${item.id}`,
      groupSeq: commentSeq,
      once: false,
    });
  }
}

export function notifyWorkTransitioned(
  store: DemoStore,
  orgId: string,
  actorId: string,
  item: WorkItem,
  category: string,
): void {
  const label = CATEGORY_LABELS[category];
  if (!label) return;
  const preview = `${item.key} ${item.title}: ${label}`;
  for (const userId of subscribersOf(item)) {
    if (userId === actorId) continue;
    ingestVisible(store, {
      recipientOrgId: orgId,
      recipientUserId: userId,
      kind: 'work_status',
      source: 'work',
      actorId,
      target: { type: 'work_item', id: item.id, parentId: null },
      preview,
      groupKey: `status:${item.id}`,
      groupSeq: item.version,
      once: false,
    });
  }
}
