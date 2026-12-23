/** The tree behind every work outline: epics, their items, and the items below those. */
export interface OutlineSource {
  id: string;
  parentId?: string | null;
  isEpic: boolean;
  done: boolean;
}

export interface OutlineNode<T extends OutlineSource> {
  item: T;
  children: OutlineNode<T>[];
  /** Kept only to show where a match sits; the filter itself did not pick it. */
  context: boolean;
}

export interface OutlineRow<T extends OutlineSource> {
  item: T;
  level: number;
  position: number;
  siblings: number;
  /** For each level above, whether that branch goes on below this row. */
  guides: readonly boolean[];
  hasChildren: boolean;
  expanded: boolean;
  context: boolean;
}

/** Work supports three levels: epic, item, child. */
export const MAX_LEVEL = 2;

/**
 * Nests `matches` under their parents. `pool` holds everything loaded, so a match whose parent was
 * filtered out still appears below that parent. Rows keep the order of `matches`; a parent shown only
 * for context sits where its first match is. A row whose parent is unknown stays at the top.
 */
export function buildOutline<T extends OutlineSource>(matches: readonly T[], pool: readonly T[] = matches): OutlineNode<T>[] {
  const known = new Map(pool.map((item) => [item.id, item]));
  for (const item of matches) known.set(item.id, item);
  const matched = new Set(matches.map((item) => item.id));
  const ordered: T[] = [];
  const added = new Set<string>();
  for (const match of matches) {
    if (added.has(match.id)) continue;
    added.add(match.id);
    const chain = [match];
    let parent = match.parentId ? known.get(match.parentId) : undefined;
    while (parent && !matched.has(parent.id) && !added.has(parent.id)) {
      added.add(parent.id);
      chain.unshift(parent);
      parent = parent.parentId ? known.get(parent.parentId) : undefined;
    }
    ordered.push(...chain);
  }
  const nodes = new Map(ordered.map((item) => [item.id, { item, children: [], context: !matched.has(item.id) } as OutlineNode<T>]));
  const roots: OutlineNode<T>[] = [];
  for (const item of ordered) {
    const node = nodes.get(item.id)!;
    const parent = item.parentId ? nodes.get(item.parentId) : undefined;
    if (parent && !loops(item, known)) parent.children.push(node);
    else roots.push(node);
  }
  return [...roots.filter((node) => node.item.isEpic), ...roots.filter((node) => !node.item.isEpic)];
}

/** Broken data must not hide a row: one that reaches itself through its parents stays at the top. */
function loops<T extends OutlineSource>(item: T, known: ReadonlyMap<string, T>): boolean {
  const seen = new Set<string>([item.id]);
  let parentId = item.parentId;
  while (parentId) {
    if (seen.has(parentId)) return true;
    seen.add(parentId);
    parentId = known.get(parentId)?.parentId;
  }
  return false;
}

/** The visible rows in order. `isFolded` is asked only about rows that have children. */
export function outlineRows<T extends OutlineSource>(
  nodes: readonly OutlineNode<T>[],
  isFolded: (item: T) => boolean,
  guides: readonly boolean[] = [],
): OutlineRow<T>[] {
  return nodes.flatMap((node, index) => {
    const hasChildren = node.children.length > 0;
    const expanded = hasChildren && !isFolded(node.item);
    const row: OutlineRow<T> = {
      item: node.item,
      level: guides.length,
      position: index + 1,
      siblings: nodes.length,
      guides,
      hasChildren,
      expanded,
      context: node.context,
    };
    return expanded ? [row, ...outlineRows(node.children, isFolded, [...guides, index < nodes.length - 1])] : [row];
  });
}

export function foldableItems<T extends OutlineSource>(nodes: readonly OutlineNode<T>[]): T[] {
  return nodes.flatMap((node) => (node.children.length ? [node.item, ...foldableItems(node.children)] : []));
}

/** Finished epics start closed, so the open work is what a person sees first. */
export function startsFolded(item: OutlineSource): boolean {
  return item.isEpic && item.done;
}

/** Counts deliverables: work that is not an epic and does not sit below another item. */
export function outlineProgress(items: readonly OutlineSource[]): { done: number; total: number } {
  const byId = new Map(items.map((item) => [item.id, item]));
  const units = items.filter((item) => {
    if (item.isEpic) return false;
    const parent = item.parentId ? byId.get(item.parentId) : undefined;
    return !parent || parent.isEpic;
  });
  return { done: units.filter((item) => item.done).length, total: units.length };
}
