// Demo-mode Work notifications written through the runtime's demoNotify bridge.
// Mirrors docs/notifications.md "Work items": never notify the actor, only notify people who can
// read the item, send at most one notification per person and action, and gate on the notifications route.
import { useCallback } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import type { FeatureKey, FeatureRoute } from '../../../api/access';
import type { DemoNotifyDraft } from '../../../api/demoRuntimeTypes';
import { useRuntime } from '../../../api/RuntimeProvider';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem, TaskProject, TaskStatus, Team, UserProfile } from '../../../types/achilles';
import { visibleWorkItems } from '../workShell/useWorkSurface';

const MAX_PREVIEW_CHARS = 140;

const STATUS_LABELS: Readonly<Record<TaskStatus, string>> = {
  triage: 'Triage',
  backlog: 'Backlog',
  todo: 'To do',
  in_progress: 'In progress',
  in_review: 'In review',
  done: 'Done',
  declined: 'Declined',
};

export interface DemoWorkNotifyContext {
  actorId: string;
  users: readonly UserProfile[];
  projects: readonly TaskProject[];
  teams: readonly Team[];
  route: (key: FeatureKey) => FeatureRoute;
  notifyDemo?: (draft: DemoNotifyDraft) => void;
}

function trimPreview(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_PREVIEW_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_PREVIEW_CHARS - 1).trimEnd()}…`;
}

function keyPrefix(item: Pick<TaskItem, 'key'>): string {
  return item.key ? `${item.key} ` : '';
}

function canNotify(ctx: DemoWorkNotifyContext): ctx is DemoWorkNotifyContext & { notifyDemo: (draft: DemoNotifyDraft) => void } {
  return ctx.route('notifications') === 'demo' && typeof ctx.notifyDemo === 'function';
}

function eligibleRecipients(
  ctx: DemoWorkNotifyContext,
  item: TaskItem,
  candidateIds: readonly (string | undefined | null)[],
  exclude?: ReadonlySet<string>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawId of candidateIds) {
    if (!rawId || rawId === ctx.actorId || seen.has(rawId) || exclude?.has(rawId)) continue;
    const user = ctx.users.find((u) => u.id === rawId);
    if (!user) continue;
    if (visibleWorkItems(user, [item], ctx.projects, ctx.teams).length === 0) continue;
    seen.add(rawId);
    out.push(rawId);
  }
  return out;
}

/** Notifies the new assignee when a work item is assigned to someone else who can read it. */
export function notifyDemoWorkAssigned(
  ctx: DemoWorkNotifyContext,
  item: TaskItem,
  newAssigneeId: string | undefined | null,
): void {
  if (!canNotify(ctx) || !newAssigneeId) return;
  const nextItem: TaskItem = { ...item, assigneeId: newAssigneeId };
  const recipients = eligibleRecipients(ctx, nextItem, [newAssigneeId]);
  if (recipients.length === 0) return;
  const preview = trimPreview(`${keyPrefix(nextItem)}${nextItem.title}`);
  for (const recipientId of recipients) {
    ctx.notifyDemo({
      recipientId,
      kind: 'work_assigned',
      actorId: ctx.actorId,
      target: { type: 'work_item', id: nextItem.id, parentId: null },
      preview,
    });
  }
}

/**
 * Notifies mentioned people (`work_mention`) and remaining assignee/reporter/watchers (`work_comment`).
 * Mention wins over comment so each person receives at most one notification for the comment.
 */
export function notifyDemoWorkCommented(
  ctx: DemoWorkNotifyContext,
  item: TaskItem,
  body: string,
  mentionIds: readonly string[],
): void {
  if (!canNotify(ctx)) return;
  const preview = trimPreview(`${item.key ? `${item.key}: ` : ''}${body}`);
  const mentioned = eligibleRecipients(ctx, item, mentionIds);
  const mentionedSet = new Set(mentioned);
  for (const recipientId of mentioned) {
    ctx.notifyDemo({
      recipientId,
      kind: 'work_mention',
      actorId: ctx.actorId,
      target: { type: 'work_item', id: item.id, parentId: null },
      preview,
    });
  }

  const watchers = eligibleRecipients(
    ctx,
    item,
    [item.assigneeId, item.reporterId, ...(item.watcherIds ?? [])],
    mentionedSet,
  );
  for (const recipientId of watchers) {
    ctx.notifyDemo({
      recipientId,
      kind: 'work_comment',
      actorId: ctx.actorId,
      target: { type: 'work_item', id: item.id, parentId: null },
      preview,
    });
  }
}

/** Notifies assignee, reporter and watchers (excluding actor) when a work item changes status. */
export function notifyDemoWorkStatusChanged(
  ctx: DemoWorkNotifyContext,
  item: TaskItem,
  nextStatus: TaskStatus,
): void {
  if (!canNotify(ctx) || nextStatus === item.status) return;
  const nextItem: TaskItem = { ...item, status: nextStatus };
  const recipients = eligibleRecipients(ctx, nextItem, [
    nextItem.assigneeId,
    nextItem.reporterId,
    ...(nextItem.watcherIds ?? []),
  ]);
  if (recipients.length === 0) return;
  const label = STATUS_LABELS[nextStatus] ?? nextStatus;
  const preview = trimPreview(`${keyPrefix(nextItem)}${nextItem.title}: ${label}`);
  for (const recipientId of recipients) {
    ctx.notifyDemo({
      recipientId,
      kind: 'work_status',
      actorId: ctx.actorId,
      target: { type: 'work_item', id: nextItem.id, parentId: null },
      preview,
    });
  }
}

/** Hook returning memoized demo-mode work notification helpers wired to runtime, access and store. */
export function useDemoWorkNotifier() {
  const runtime = useRuntime();
  const access = useAccess();
  const { currentUser, users, projects, teams } = useAchilles();

  const ctx = useCallback(
    (): DemoWorkNotifyContext => ({
      actorId: currentUser.id,
      users,
      projects,
      teams,
      route: access.route,
      notifyDemo: runtime.notifyDemo,
    }),
    [currentUser.id, users, projects, teams, access.route, runtime.notifyDemo],
  );

  const notifyAssigned = useCallback(
    (item: TaskItem, newAssigneeId: string | undefined | null) =>
      notifyDemoWorkAssigned(ctx(), item, newAssigneeId),
    [ctx],
  );

  const notifyCommented = useCallback(
    (item: TaskItem, body: string, mentionIds: readonly string[]) =>
      notifyDemoWorkCommented(ctx(), item, body, mentionIds),
    [ctx],
  );

  const notifyStatusChanged = useCallback(
    (item: TaskItem, nextStatus: TaskStatus) =>
      notifyDemoWorkStatusChanged(ctx(), item, nextStatus),
    [ctx],
  );

  return { notifyAssigned, notifyCommented, notifyStatusChanged };
}
