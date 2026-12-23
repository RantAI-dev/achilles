// Enter, a join, a quote or a list around a paragraph write its text anew, so the items an anchor
// names are deleted while the words still stand. They are looked for once more, only where they stood.
import type { Node } from '@tiptap/pm/model';
import type { EditorState } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import type { AnchorDraft, TextRange } from './anchors';
import { isControl, MAX_QUOTE_CODE_POINTS, quoteBetween } from './quote';

/** The top-level block of each end, by the id of its item. */
type Blocks = [Y.ID | null, Y.ID | null];

interface End {
  standing: boolean;
  /** Null when Yjs has collected what would say where the end was. */
  block: Y.ID | null;
}

/**
 * Where each end of a thread was last seen in this document. Somebody else's wrap or join lets Yjs
 * collect the deleted items at once, and then nothing else says where they were.
 */
const seen = new WeakMap<Y.Doc, Map<string, Blocks>>();
/** What the last second look of a thread read and found. `match` counts from the first block read. */
interface Look {
  read: readonly Node[];
  quoted: string;
  match: TextRange | null;
}

/** By the ends. A block's node stays the same object until it changes, so a look is good until then. */
const looked = new WeakMap<Y.Doc, Map<string, Look>>();

/** The item `id` names, or the one an undo of this browser put in its place. */
function structAt(doc: Y.Doc, id: Y.ID): Y.Item | Y.GC | null {
  if (Y.getState(doc.store, id.client) <= id.clock) return null;
  const struct = Y.getItem(doc.store, id) as Y.Item | Y.GC;
  if (!(struct instanceof Y.Item) || !struct.redone) return struct;
  return structAt(doc, Y.createID(struct.redone.client, struct.redone.clock + id.clock - struct.id.clock));
}

/** The child of the root that holds `item`, or `item` itself. */
function topOf(item: Y.Item): Y.Item {
  const holder = (item.parent as Y.AbstractType<unknown>)._item;
  return holder ? topOf(holder) : item;
}

function endOf(doc: Y.Doc, encoded: string): End {
  const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
  const id = Y.decodeRelativePosition(bytes).item;
  const struct = id && structAt(doc, id);
  if (!(struct instanceof Y.Item)) return { standing: false, block: null };
  return { standing: !struct.deleted, block: topOf(struct).id };
}

/** The place among the top-level blocks where the block of `id` is or was. */
function placeOf(doc: Y.Doc, id: Y.ID): number | null {
  const item = structAt(doc, id);
  if (!(item instanceof Y.Item)) return null;
  let place = 0;
  for (let left = item.left; left; left = left.left) if (!left.deleted && left.countable) place += left.length;
  return place;
}

/** An object, so that a test can count the looks. */
export const search = {
  /** The only place from the block `first` to the block `last` that reads as the quote, newlines aside. */
  onlyMatch(doc: Node, first: number, last: number, quoted: string): TextRange | null {
    const wanted = quoted.replaceAll('\n', '');
    if (!wanted) return null;
    let start = 0;
    for (let i = 0; i < first; i += 1) start += doc.child(i).nodeSize;
    let end = start;
    for (let i = first; i <= last; i += 1) end += doc.child(i).nodeSize;
    let text = '';
    const positions: number[] = [];
    doc.nodesBetween(start, end, (node, pos) => {
      if (!node.isText && !node.isLeaf) return;
      const own = node.isText ? node.text! : '\ufffc';
      for (let i = 0; i < own.length; i += 1) {
        if (own[i] === '\n' || isControl(own[i])) continue;
        text += own[i];
        positions.push(pos + i);
      }
    });
    const at = text.indexOf(wanted);
    if (at < 0 || text.indexOf(wanted, at + 1) >= 0) return null;
    const range = { from: positions[at], to: positions[at + wanted.length - 1] + 1 };
    return quoteBetween(doc, range).replaceAll('\n', '') === wanted ? range : null;
  },
};

/** The blocks that hold the ends of `range` now. */
function blocksAt(doc: Node, root: Y.XmlFragment, { from, to }: TextRange): Blocks {
  const children = root.toArray() as Y.XmlElement[];
  const [first, last] = [from, to - 1].map((pos) => children[doc.resolve(pos).index(0)]?._item?.id ?? null);
  return [first, last];
}

/**
 * The thread's text where it now stands: `resolved` while both of its ends stand, else the one place
 * near them that reads the same, else `resolved` after all.
 */
export function followText(state: EditorState, thread: AnchorDraft, resolved: TextRange | null): TextRange | null {
  const sync = ySyncPluginKey.getState(state);
  if (!sync?.binding) return resolved;
  const doc = sync.doc as Y.Doc;
  const key = `${thread.anchor.start} ${thread.anchor.end}`;
  const known = seen.get(doc) ?? new Map<string, Blocks>();
  seen.set(doc, known);
  let ends: End[];
  try {
    ends = [endOf(doc, thread.anchor.start), endOf(doc, thread.anchor.end)];
  } catch {
    // Bytes of somebody's client that say nothing here.
    return resolved;
  }
  const before = known.get(key);
  const blocks: Blocks = [ends[0].block ?? before?.[0] ?? null, ends[1].block ?? before?.[1] ?? null];
  if (resolved && ends[0].standing && ends[1].standing) {
    known.set(key, blocks);
    return resolved;
  }
  if ([...thread.quotedText].length >= MAX_QUOTE_CODE_POINTS) return resolved;

  const places = blocks.flatMap((block) => (block && placeOf(doc, block)) ?? []);
  if (places.length === 0) return resolved;
  const count = state.doc.childCount;
  // A block on either side too: a split or a join moves the text by one.
  const first = Math.max(0, Math.min(...places, count - 1) - 1);
  const last = Math.min(count - 1, Math.max(...places) + 1);
  const read = Array.from({ length: last - first + 1 }, (_, i) => state.doc.child(first + i));
  let start = 0;
  for (let i = 0; i < first; i += 1) start += state.doc.child(i).nodeSize;

  const looks = looked.get(doc) ?? new Map<string, Look>();
  looked.set(doc, looks);
  let look = looks.get(key);
  const same = look?.quoted === thread.quotedText && look.read.length === read.length;
  if (!look || !same || look.read.some((node, i) => node !== read[i])) {
    const match = search.onlyMatch(state.doc, first, last, thread.quotedText);
    if (match) known.set(key, blocksAt(state.doc, sync.type as Y.XmlFragment, match));
    look = { read, quoted: thread.quotedText, match: match && { from: match.from - start, to: match.to - start } };
    looks.set(key, look);
  }
  return look.match ? { from: start + look.match.from, to: start + look.match.to } : resolved;
}
