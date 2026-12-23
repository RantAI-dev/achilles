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

function count(node: Node): Counts {
  let found = counted.get(node);
  if (found) return found;
  found = {
    maxDepth: 0,
    maxNodes: 1,
    maxTopLevelBlockNodes: 0,
    maxTextblockBytes: 0,
    maxTableRows: 0,
    maxTableCols: 0,
  };
  if (node.isTextblock) {
    node.forEach((child) => {
      if (child.text) found!.maxTextblockBytes += encoder.encode(child.text).length;
    });
  }
  if (node.type.name === 'table') {
    found.maxTableRows = node.childCount;
    found.maxTableCols = TableMap.get(node).width;
  }
  for (const child of node.content.content) {
    const inner = count(child);
    // A text node adds no level: it is part of its block.
    found.maxDepth = Math.max(found.maxDepth, child.isText ? 0 : inner.maxDepth + 1);
    found.maxNodes += inner.maxNodes;
    found.maxTextblockBytes = Math.max(found.maxTextblockBytes, inner.maxTextblockBytes);
    found.maxTableRows = Math.max(found.maxTableRows, inner.maxTableRows);
    found.maxTableCols = Math.max(found.maxTableCols, inner.maxTableCols);
  }
  counted.set(node, found);
  return found;
}

function countDoc(doc: Node): Counts {
  const found = count(doc);
  // The document itself is not one of its nodes.
  return { ...found, maxNodes: found.maxNodes - 1, maxTopLevelBlockNodes: doc.childCount };
}

/**
 * Whether `after` is over a limit by more than `before` already was. A document that is over one can
 * still be edited, and made smaller.
 */
export function breaksLimit(before: Node, after: Node, limits: Limits = LIMITS): boolean {
  const was = countDoc(before);
  const is = countDoc(after);
  return (Object.keys(limits) as (keyof Limits)[]).some((key) => is[key] > limits[key] && is[key] > was[key]);
}
