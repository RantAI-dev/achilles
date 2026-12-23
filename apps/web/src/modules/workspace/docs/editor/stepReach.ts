// Whether an undo or redo step may bring back much, or take the document to one of its limits. Judged
// by the items it would bring back and what the document holds, without running it.
import type { Node } from '@tiptap/pm/model';
import * as Y from 'yjs';
import { MAX_UPDATE_BYTES } from './changeSize';
import { countsOf, LIMITS, type Limits } from './docLimits';

type StackItem = Y.UndoManager['undoStack'][number];

const encoder = new TextEncoder();
const bytes = (value: string): number => encoder.encode(value).length;

/** The structs that hold a clock range of `deleted`. */
function* structsOf(doc: Y.Doc, deleted: StackItem['deletions']): Generator<Y.Item> {
  for (const [client, ranges] of deleted.clients) {
    const structs = doc.store.clients.get(client) ?? [];
    for (const { clock, len } of ranges) {
      for (let at = Y.findIndexSS(structs as Y.Item[], clock); at < structs.length; at += 1) {
        const struct = structs[at];
        if (struct.id.clock >= clock + len) break;
        if (struct instanceof Y.Item) yield struct;
      }
    }
  }
}

/** More than one item takes besides what it holds. */
const ITEM_BYTES = 30;

/** Never fewer than the item takes when it is written again. */
export function bytesIn({ content }: Y.Item): number {
  // A UTF-16 unit is at most three bytes.
  if (content instanceof Y.ContentString) return ITEM_BYTES + 3 * content.str.length;
  if (content instanceof Y.ContentFormat) return ITEM_BYTES + bytes(JSON.stringify([content.key, content.value]));
  if (content instanceof Y.ContentDeleted) return 0;
  return ITEM_BYTES + bytes(JSON.stringify(content instanceof Y.ContentType ? '' : content.getContent()));
}

/** What the next step would bring back. It goes further down only past steps that may change nothing. */
function broughtBy(doc: Y.Doc, stack: StackItem[]): Set<Y.Item> {
  const brought = new Set<Y.Item>();
  for (let at = stack.length - 1; at >= 0; at -= 1) {
    for (const item of structsOf(doc, stack[at].deletions)) brought.add(item);
    for (const item of structsOf(doc, stack[at].insertions)) if (!item.deleted) return brought;
  }
  return brought;
}

/** What is read of a shared type, whatever its events are. */
type Shared = Pick<Y.AbstractType<unknown>, '_item' | '_start' | '_map'>;

/** The type itself, or what an earlier undo or redo brought back in its place. */
function now(doc: Y.Doc, type: Shared): Shared {
  for (let redone = type._item?.redone; redone; redone = type._item?.redone) {
    const item = Y.getItem(doc.store, redone);
    if (!(item instanceof Y.Item && item.content instanceof Y.ContentType)) break;
    type = item.content.type;
  }
  return type;
}

const parentOf = (doc: Y.Doc, type: Shared): Shared | null =>
  type._item ? now(doc, type._item.parent as Shared) : null;

const nameOf = (type: Shared): string => (type instanceof Y.XmlElement ? type.nodeName : '');

/** The bytes of text the block shows now. */
function textNow(block: Y.XmlElement): number {
  let found = 0;
  for (const child of block.toArray()) {
    if (!(child instanceof Y.XmlText)) continue;
    for (let item = child._start; item; item = item.right) {
      if (!item.deleted && item.content instanceof Y.ContentString) found += bytes(item.content.str);
    }
  }
  return found;
}

/**
 * An upper bound for the rows and columns the table may have afterwards. `returning` holds, per table
 * or row made anew, what left the one it replaces and is still listed there.
 */
function tableAfter(
  table: Shared,
  brought: Set<Y.Item>,
  returning: Map<Shared, Y.XmlElement[]>,
): { rows: number; cols: number } {
  const there = (type: Shared) => {
    const found = [...(returning.get(type) ?? [])];
    for (let item = type._start; item; item = item.right) {
      if (item.deleted && !brought.has(item)) continue;
      if (item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlElement) {
        found.push(item.content.type);
      }
    }
    return found;
  };
  const span = (cell: Y.XmlElement, name: 'colspan' | 'rowspan') => {
    let found = 1;
    // Also a value it had before, which the step may give back.
    for (let item = cell._map.get(name) ?? null; item; item = item.left) {
      if (item.content instanceof Y.ContentAny) found = Math.max(found, Number(item.content.arr.at(-1)) || 1);
    }
    return found;
  };
  const rows = there(table);
  let widest = 0;
  // A cell that reaches down widens the rows below it.
  let reaching = 0;
  for (const row of rows) {
    let width = 0;
    for (const cell of there(row)) {
      width += span(cell, 'colspan');
      if (span(cell, 'rowspan') > 1) reaching += span(cell, 'colspan');
    }
    widest = Math.max(widest, width);
  }
  return { rows: rows.length, cols: widest + reaching };
}

/** Whether the step has to be tried on a copy before it may run. */
export function needsTrial(doc: Y.Doc, stack: StackItem[], shown: Node, limits: Limits = LIMITS): boolean {
  const brought = broughtBy(doc, stack);
  if (brought.size === 0) return false;
  const root = doc.getXmlFragment('default');
  const held = countsOf(shown);
  let size = 0;
  let nodes = held.maxNodes;
  let blocks = held.maxTopLevelBlockNodes;
  const texts = new Map<Y.XmlElement, number>();
  const tables = new Set<Shared>();
  const returning = new Map<Shared, Y.XmlElement[]>();
  for (const item of brought) {
    size += bytesIn(item);
    const parent = now(doc, item.parent as Shared);
    const { content } = item;
    if (content instanceof Y.ContentType) {
      nodes += 1;
      if (parent === root) blocks += 1;
      let depth = 1;
      for (let above = parent; above !== root && above._item; above = parentOf(doc, above)!) depth += 1;
      if (content.type instanceof Y.XmlElement) {
        if (depth > limits.maxDepth) return true;
        if (parent !== item.parent) returning.set(parent, [...(returning.get(parent) ?? []), content.type]);
      }
    } else if (content instanceof Y.ContentString || content instanceof Y.ContentFormat) {
      // Text that goes into the middle of a run makes two more nodes of it.
      nodes += 2;
      const block = parentOf(doc, parent);
      if (content instanceof Y.ContentString && block instanceof Y.XmlElement) {
        texts.set(block, (texts.get(block) ?? textNow(block)) + bytes(content.str));
      }
    }
    for (let above: Shared | null = parent; above; above = parentOf(doc, above)) {
      if (nameOf(above) === 'table') tables.add(above);
    }
  }
  if (size > MAX_UPDATE_BYTES / 2 || nodes > limits.maxNodes || blocks > limits.maxTopLevelBlockNodes) return true;
  for (const found of texts.values()) if (found > limits.maxTextblockBytes) return true;
  for (const table of tables) {
    const { rows, cols } = tableAfter(table, brought, returning);
    if (rows > limits.maxTableRows || cols > limits.maxTableCols) return true;
  }
  return false;
}
