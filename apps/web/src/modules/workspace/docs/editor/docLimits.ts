// The limits a document must keep while it is edited. Each node is counted once and remembered, so a
// key press counts only the blocks it changed.
import type { Node } from '@tiptap/pm/model';
import { TableMap } from '@tiptap/pm/tables';

/** The limits for editing in doc-schema.v1.json; the parity test compares them. */
export const LIMITS = {
  maxDepth: 32,
  maxNodes: 200_000,
  maxTopLevelBlockNodes: 40_000,
  maxTextblockBytes: 131_072,
  maxTableRows: 1_000,
  maxTableCols: 100,
};

export type Limits = typeof LIMITS;

/** What a subtree holds, each number named after its limit. */
type Counts = Limits;

const counted = new WeakMap<Node, Counts>();
const encoder = new TextEncoder();
const none = (): Counts => ({
  maxDepth: 0,
  maxNodes: 0,
  maxTopLevelBlockNodes: 0,
  maxTextblockBytes: 0,
  maxTableRows: 0,
  maxTableCols: 0,
});

/** What the nodes hold together, one level below their parent. */
function together(nodes: readonly Node[]): Counts {
  const found = none();
  for (const node of nodes) {
    const inner = count(node);
    // A text node adds no level: it is part of its block.
    found.maxDepth = Math.max(found.maxDepth, node.isText ? 0 : inner.maxDepth + 1);
    found.maxNodes += inner.maxNodes;
    found.maxTextblockBytes = Math.max(found.maxTextblockBytes, inner.maxTextblockBytes);
    found.maxTableRows = Math.max(found.maxTableRows, inner.maxTableRows);
    found.maxTableCols = Math.max(found.maxTableCols, inner.maxTableCols);
  }
  return found;
}

function count(node: Node): Counts {
  let found = counted.get(node);
  if (found) return found;
  found = together(node.content.content);
  found.maxNodes += 1;
  if (node.isTextblock) {
    for (const child of node.content.content) {
      if (child.text) found.maxTextblockBytes += encoder.encode(child.text).length;
    }
  }
  if (node.type.name === 'table') {
    // A table inside this one may be the larger.
    found.maxTableRows = Math.max(found.maxTableRows, node.childCount);
    found.maxTableCols = Math.max(found.maxTableCols, TableMap.get(node).width);
  }
  counted.set(node, found);
  return found;
}

/** What the whole document holds, each number named after its limit. */
export const countsOf = (doc: Node): Limits => {
  const found = together(doc.content.content);
  found.maxTopLevelBlockNodes = doc.childCount;
  return found;
};

/** Counts a loaded document ahead of the first change that needs it. */
export const countAhead = (doc: Node): void => void together(doc.content.content);

/**
 * Whether `after` is over a limit by more than `before` already was. A document that is over one can
 * still be edited, and made smaller. Only the blocks that differ are looked at, unless they grew.
 */
export function breaksLimit(before: Node, after: Node, limits: Limits = LIMITS): boolean {
  if (after.childCount > limits.maxTopLevelBlockNodes && after.childCount > before.childCount) return true;
  const old = before.content.content;
  const now = after.content.content;
  const most = Math.min(old.length, now.length);
  let left = 0;
  while (left < most && old[left] === now[left]) left += 1;
  let right = 0;
  while (right < most - left && old[old.length - right - 1] === now[now.length - right - 1]) right += 1;
  const was = together(old.slice(left, old.length - right));
  const is = together(now.slice(left, now.length - right));
  let same: Counts | null = null;
  const rest = () => (same ??= together([...now.slice(0, left), ...now.slice(now.length - right)]));
  return (Object.keys(limits) as (keyof Limits)[]).some((key) => {
    if (is[key] <= was[key]) return false;
    // Nodes add up over the document; of the others only the largest counts.
    if (key === 'maxNodes') return rest()[key] + is[key] > limits[key];
    return is[key] > limits[key] && is[key] > rest()[key];
  });
}
