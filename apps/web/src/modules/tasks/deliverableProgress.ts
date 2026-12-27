/**
 * Shared deliverable-completion rule matching `crates/achilles-tasks/src/delivery/controls.rs::deliverables`:
 * - A deliverable is an active (not archived, not declined) non-epic item whose parent is empty or an epic.
 * - A deliverable counts as done only when it is done AND has no open active direct child.
 */
export interface DeliverableNode {
  id: string;
  parentId?: string | null;
  isEpic: boolean;
  /** Active excludes archived and declined items. Defaults to true when omitted. */
  active?: boolean;
  done: boolean;
}

export function isDeliverableNode(
  item: DeliverableNode,
  byId: ReadonlyMap<string, DeliverableNode>,
): boolean {
  if (item.isEpic || item.active === false) return false;
  const parent = item.parentId ? byId.get(item.parentId) : undefined;
  return !parent || parent.isEpic;
}

export function deliverableIdsWithOpenChild(items: readonly DeliverableNode[]): Set<string> {
  const parents = new Set<string>();
  for (const item of items) {
    if (item.parentId && item.active !== false && !item.done) {
      parents.add(item.parentId);
    }
  }
  return parents;
}

export function isDeliverableDone(
  item: DeliverableNode,
  openParents: ReadonlySet<string>,
): boolean {
  return item.done && !openParents.has(item.id);
}

export function countDeliverableProgress(items: readonly DeliverableNode[]): {
  done: number;
  total: number;
} {
  const byId = new Map(items.map((item) => [item.id, item]));
  const openParents = deliverableIdsWithOpenChild(items);
  let total = 0;
  let done = 0;
  for (const item of byId.values()) {
    if (!isDeliverableNode(item, byId)) continue;
    total += 1;
    if (isDeliverableDone(item, openParents)) done += 1;
  }
  return { done, total };
}
