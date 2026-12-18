import type { TaskItem, TaskSubtask } from '../types/achilles';
import { addDaysIso, parseTaskDate, getTaskDateBucket } from './taskDates';

export const workParent = (item: TaskItem) => item.parentId ?? item.epicId;

export function nextWorkKey(items: TaskItem[], prefix = 'WRK-'): string {
  let last = prefix === 'WRK-' ? 0 : 100;
  for (const { key } of items) {
    if (!key?.startsWith(prefix)) continue;
    const n = Number(key.slice(prefix.length));
    if (Number.isSafeInteger(n)) last = Math.max(n, last);
  }
  return prefix + (last + 1);
}

export function normalizeParent(items: TaskItem[], patch: Partial<TaskItem>): Partial<TaskItem> {
  if (!('parentId' in patch || 'epicId' in patch)) return patch;
  const parentId = 'parentId' in patch ? patch.parentId : patch.epicId;
  const parent = items.find((t) => t.id === parentId);
  return { ...patch, parentId, epicId: parent?.issueType === 'epic' ? parentId : undefined };
}

function graphProblem(rows: TaskItem[], item: TaskItem) {
  const ids = new Map(rows.map((t) => [t.id, t]));
  const keys = new Map(rows.filter((t) => t.key).map((t) => [t.key, t.id]));
  const children = new Map<string, string[]>();
  for (const row of rows) {
    const parent = workParent(row);
    if (parent) children.set(parent, [...(children.get(parent) ?? []), row.id]);
  }
  const parentId = workParent(item);
  if (parentId) {
    const parent = ids.get(parentId);
    if (!parent || parent.projectId !== item.projectId) return 'Choose a parent in the same project.';
    if (item.issueType === 'epic') return 'An epic must stay at the top level.';
    if (parent.completed && parent.issueType !== 'epic') return 'Reopen the parent first.';
    if (parent.workType === 'Approval') return 'Approvals cannot have children.';
  }
  if (item.workType === 'Approval' && children.has(item.id)) return 'Move the children first.';
  const checkDepth = (id: string, depth: number): boolean =>
    depth <= 2 && (children.get(id) ?? []).every((child) => checkDepth(child, depth + 1));
  let depth = 0;
  for (let id = parentId; id;) {
    if (++depth > 2) return 'Work supports three levels.';
    const parent = ids.get(id);
    if (!parent) return 'Parent unavailable.';
    id = workParent(parent);
  }
  if (!checkDepth(item.id, depth)) return 'The move would exceed three levels.';
  const seen = new Set<string>();
  const queue = [item.id];
  while (queue.length) {
    const id = queue.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const row = ids.get(id);
    const next = [...(children.get(id) ?? [])];
    if (row?.blockedByKey) {
      const target = keys.get(row.blockedByKey);
      if (!target || ids.get(target)?.issueType === 'epic') return 'Choose an available non-epic prerequisite.';
      next.push(target);
    }
    if (next.includes(item.id)) return 'This would create a circular dependency.';
    queue.push(...next);
  }
  return null;
}

export function pendingPrerequisite(item: TaskItem): boolean {
  return !item.completed && item.status !== 'done' && item.status !== 'declined' &&
    !('archived' in item && item.archived === true);
}

export function workChangeError(items: TaskItem[], target: TaskItem, patch: Partial<TaskItem>): string | null {
  const next = { ...target, ...normalizeParent(items, patch) };
  const moving = target.projectId !== next.projectId;
  const children = items.filter((t) => workParent(t) === target.id);
  if (moving && (workParent(target) || children.length))
    return 'Detach the parent and children before moving this item.';
  if ('title' in patch && (!next.title.trim() || next.title.trim().length > 160))
    return 'Use a title of 1 to 160 characters.';
  if (
    ('dueDate' in patch || 'startDate' in patch) &&
    next.startDate &&
    next.dueDate &&
    next.startDate > next.dueDate
  )
    return 'Start date must be on or before the due date.';
  if (
    'parentId' in patch ||
    'epicId' in patch ||
    'blockedByKey' in patch ||
    'issueType' in patch ||
    'workType' in patch
  ) {
    const issue = graphProblem([...items.filter((t) => t.id !== target.id), next], next);
    if (issue) return issue;
  }
  if ('status' in patch || 'completed' in patch) {
    if (next.issueType === 'epic') return 'Epic progress follows its children.';
    if (target.workType === 'Approval' || next.workType === 'Approval') return 'Decide this approval in Requests.';
    const finishing = patch.completed === true || patch.status === 'done';
    const advancing = finishing || patch.status === 'in_progress' || patch.status === 'in_review';
    const waitingOnChildren = advancing && children.some(pendingPrerequisite);
    if (
      advancing &&
      next.blockedByKey &&
      !items.some((t) => t.key === next.blockedByKey && !pendingPrerequisite(t))
    )
      return waitingOnChildren ? 'Resolve the prerequisite and finish open children first.' : 'Resolve the prerequisite first.';
    if (waitingOnChildren) return 'Finish open children first.';
  }
  return null;
}

export function rollUpEpics(items: TaskItem[]): TaskItem[] {
  const groups = new Map<string, TaskItem[]>();
  for (const item of items) {
    const parent = workParent(item);
    if (!parent || item.status === 'declined') continue;
    const rows = groups.get(parent) ?? [];
    rows.push(item);
    groups.set(parent, rows);
  }
  return items.map((t) => {
    if (t.issueType !== 'epic') return t;
    const rows = groups.get(t.id) ?? [];
    const status =
      rows.length && rows.every((c) => c.completed)
        ? 'done'
        : rows.some((c) => ['in_progress', 'in_review', 'done'].includes(c.status))
          ? 'in_progress'
          : 'todo';
    if (t.status === status && t.completed === (status === 'done')) return t;
    return {
      ...t,
      status,
      completed: status === 'done',
      bucket: getTaskDateBucket(t.dueDate, status === 'done', status),
    };
  });
}

export function promoteStep(
  items: TaskItem[],
  id: string,
  stepId: string,
  childId: string,
  prefix?: string,
): TaskItem[] {
  const owner = items.find((t) => t.id === id);
  const step = owner?.subtasks?.find((s) => s.id === stepId);
  if (!owner || !step || step.done || step.promotedId || items.some((t) => t.id === childId)) return items;
  const child: TaskItem = {
    id: childId,
    key: nextWorkKey(items, prefix),
    title: step.title,
    issueType: 'task',
    parentId: id,
    epicId: owner.issueType === 'epic' ? id : undefined,
    projectId: owner.projectId,
    teamId: owner.teamId,
    assigneeId: owner.assigneeId,
    reporterId: owner.reporterId,
    priority: owner.priority,
    dueDate: owner.dueDate,
    status: 'todo',
    completed: false,
    bucket: getTaskDateBucket(owner.dueDate, false, 'todo'),
    sourceModule: 'tasks',
    sourceType: 'personal',
    sourceLabel: owner.key ?? 'Checklist',
    sourceEntityId: id,
  };
  if (workChangeError(items, child, { parentId: id, title: step.title })) return items;
  const mark = (s: TaskSubtask) => (s.id === stepId ? { ...s, promotedId: childId, done: true } : s);
  return rollUpEpics([
    child,
    ...items.map((t) => (t.id === id ? { ...t, subtasks: t.subtasks?.map(mark) } : t)),
  ]);
}

export function repeatAfterCompletion(
  items: TaskItem[],
  id: string,
  nextId: string,
  prefix?: string,
): TaskItem[] {
  const row = items.find((t) => t.id === id);
  if (!row?.repeat || row.status !== 'done' || items.some((t) => t.previousOccurrenceId === id)) return items;
  const base = parseTaskDate(row.dueDate);
  if (!base) return items;
  const monthEnd = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 2, 0));
  const next = new Date(
    Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, Math.min(base.getUTCDate(), monthEnd.getUTCDate())),
  );
  const days = row.repeat === 'weekly' ? 7 : Math.round((next.getTime() - base.getTime()) / 86400000);
  const dueDate = addDaysIso(row.dueDate, days);
  return [
    {
      ...row,
      id: nextId,
      key: nextWorkKey(items, prefix),
      previousOccurrenceId: id,
      status: 'todo',
      completed: false,
      startDate: row.startDate ? addDaysIso(row.startDate, days) : undefined,
      dueDate,
      bucket: getTaskDateBucket(dueDate, false, 'todo'),
      publishDate: row.publishDate ? addDaysIso(row.publishDate, days) : undefined,
      comments: [],
      activityLog: [],
      subtasks: [],
      blockedByKey: undefined,
      sprintId: undefined,
    },
    ...items,
  ];
}
