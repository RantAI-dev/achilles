import type { WorkItem, WorkState } from '../state';
import { deliveryExtras } from '../delivery/models';

export function childrenOf(state: WorkState, itemId: string): WorkItem[] {
  const children: WorkItem[] = [];
  for (const item of state.items.values()) {
    if (item.parentId === itemId) children.push(item);
  }
  return children;
}

export function itemDepth(state: WorkState, itemId: string): number {
  let depth = 0;
  let current = state.items.get(itemId);
  const seen = new Set<string>();
  while (current?.parentId && !seen.has(current.id)) {
    seen.add(current.id);
    const parent = state.items.get(current.parentId);
    if (!parent) break;
    depth += 1;
    if (depth > 16) break;
    current = parent;
  }
  return depth;
}

export function subtreeHeight(state: WorkState, itemId: string): number {
  let max = 0;
  const stack: Array<{ id: string; depth: number; path: Set<string> }> = [
    { id: itemId, depth: 0, path: new Set([itemId]) },
  ];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > max) max = current.depth;
    if (current.depth >= 16) continue;
    for (const item of state.items.values()) {
      if (item.parentId !== current.id || current.path.has(item.id)) continue;
      const nextPath = new Set(current.path);
      nextPath.add(item.id);
      stack.push({ id: item.id, depth: current.depth + 1, path: nextPath });
    }
  }
  return max;
}

export interface WaitGraphOptions {
  ignoreParentChild?: string | null;
  ignoreRequiresSource?: string | null;
}

/**
 * Unified wait graph: hierarchy edges parent -> child and dependency edges item -> prerequisite.
 * Includes private items (the graph is org-wide), matching the server's cycle checks.
 */
export function waitGraphReaches(
  state: WorkState,
  start: string,
  target: string,
  options: WaitGraphOptions = {},
): boolean {
  if (start === target) return true;
  const visited = new Set<string>([start]);
  const queue = [start];
  while (queue.length > 0) {
    const node = queue.shift()!;
    const next: string[] = [];
    for (const item of state.items.values()) {
      if (item.parentId === node && item.id !== (options.ignoreParentChild ?? null)) next.push(item.id);
    }
    if (node !== (options.ignoreRequiresSource ?? null)) {
      const src = state.items.get(node);
      if (src) next.push(...src.blockedByIds);
    }
    for (const candidate of next) {
      if (candidate === target) return true;
      if (!visited.has(candidate)) {
        visited.add(candidate);
        queue.push(candidate);
      }
    }
  }
  return false;
}

export function activeBlockers(state: WorkState, item: WorkItem): WorkItem[] {
  const blockers: WorkItem[] = [];
  for (const blockerId of item.blockedByIds) {
    const target = state.items.get(blockerId);
    if (target && !target.isArchived && target.category !== 'done' && target.category !== 'declined') {
      blockers.push(target);
    }
  }
  for (const child of state.items.values()) {
    if (child.parentId === item.id && !child.isArchived && child.category !== 'done' &&
        child.category !== 'declined' && !item.blockedByIds.includes(child.id)) blockers.push(child);
  }
  for (const link of deliveryExtras(state).approvalLinks.values()) {
    if (link.itemId === item.id && link.status !== 'approved') {
      // Approval gates participate in the same readiness predicate; callers only assert length.
      if (!blockers.includes(item)) blockers.push(item);
      break;
    }
  }
  return blockers;
}

export function recomputeEpicCategory(state: WorkState, parentId: string, now: string): void {
  const parent = state.items.get(parentId);
  if (!parent || parent.typeKey !== 'epic') return;
  const categories: string[] = [];
  for (const child of state.items.values()) {
    if (child.parentId === parentId && !child.isArchived && child.category !== 'declined') {
      categories.push(child.category);
    }
  }
  let next: string;
  if (categories.length === 0) next = 'todo';
  else if (categories.every((category) => category === 'done')) next = 'done';
  else if (categories.every((category) => category === 'triage' || category === 'backlog' || category === 'todo')) next = 'todo';
  else next = 'in_progress';
  if (parent.category !== next) {
    parent.category = next;
    parent.updatedAt = now;
  }
}
