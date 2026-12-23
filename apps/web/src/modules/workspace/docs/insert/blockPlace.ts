// Where a block that arrives at a position goes, without cutting a paragraph in two.
import type { Node, NodeType } from '@tiptap/pm/model';
import type { EditorState, Transaction } from '@tiptap/pm/state';

/** The place at or nearest to `pos` that can hold a block of `type`. */
export function placeForBlock(doc: Node, pos: number, type: NodeType): number {
  const at = Math.max(0, Math.min(pos, doc.content.size));
  const $pos = doc.resolve(at);
  if (!$pos.parent.isTextblock && $pos.parent.canReplaceWith($pos.index(), $pos.index(), type)) return at;
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    const container = $pos.node(depth - 1);
    const index = $pos.index(depth - 1);
    const atStart = depth === $pos.depth && $pos.parentOffset === 0;
    for (const i of atStart ? [index, index + 1] : [index + 1, index]) {
      if (container.canReplaceWith(i, i, type)) return i === index ? $pos.before(depth) : $pos.after(depth);
    }
  }
  return doc.content.size;
}

/** Inserts `node` near `pos`, and after the last block leaves a paragraph to type in. */
export function insertBlock(state: EditorState, pos: number, node: Node): { tr: Transaction; at: number } {
  const at = placeForBlock(state.doc, pos, node.type);
  const tr = state.tr.insert(at, node);
  if (at + node.nodeSize === tr.doc.content.size) {
    tr.insert(tr.doc.content.size, state.schema.nodes.paragraph.create());
  }
  return { tr, at };
}
