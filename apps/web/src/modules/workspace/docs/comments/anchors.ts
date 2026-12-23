// Where a thread sits in the text: two Yjs relative positions that each name an item, and the quote
// between them (docs/doc-comments.md "Anchors and quotes").
import type { Node } from '@tiptap/pm/model';
import type { EditorState } from '@tiptap/pm/state';
import { relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';

const MAX_QUOTE_CODE_POINTS = 500;

export interface Anchor {
  start: string;
  end: string;
}

export interface AnchorDraft {
  anchor: Anchor;
  generation: number;
  quotedText: string;
}

export interface TextRange {
  from: number;
  to: number;
}

const isControl = (char: string) =>
  char !== '\n' && char !== '\t' && (char < ' ' || (char >= '\u007f' && char <= '\u009f'));

/** The one quote function: a new thread stores it and another generation compares with it. */
function quoteBetween(doc: Node, { from, to }: TextRange): string {
  const points = [...doc.textBetween(from, to, '\n', '\ufffc')].filter((char) => !isControl(char));
  return points.slice(0, MAX_QUOTE_CODE_POINTS).join('');
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** The part of the range from its first character or object to its last, or null when it has none. */
function content(doc: Node, from: number, to: number): TextRange | null {
  let found: TextRange | null = null;
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isText && !node.isLeaf) return;
    let start = Math.max(pos, from);
    let end = Math.min(pos + node.nodeSize, to);
    if (node.isText) {
      if (end <= start) return;
      // Half of an emoji is no character.
      if (isLow(node.text!.charCodeAt(start - pos))) start -= 1;
      if (isHigh(node.text!.charCodeAt(end - pos - 1))) end += 1;
    } else if (start !== pos || end !== pos + node.nodeSize) {
      return;
    }
    found = { from: found?.from ?? start, to: end };
  });
  return found;
}

type Shared = Y.XmlFragment | Y.XmlText;

/** The positions a shared node takes in the editor. */
function sizeOf(node: Y.XmlElement | Y.XmlText, state: EditorState): number {
  if (node instanceof Y.XmlText) return node.length;
  if (state.schema.nodes[node.nodeName]?.isLeaf) return 1;
  return node.toArray().reduce<number>((size, child) => size + sizeOf(child as Y.XmlElement, state), 2);
}

/** The shared type that holds what stands after `pos`, and its index there. */
function locate(state: EditorState, parent: Y.XmlFragment, pos: number): { type: Shared; index: number } | null {
  let start = 0;
  const children = parent.toArray() as (Y.XmlElement | Y.XmlText)[];
  for (const [index, child] of children.entries()) {
    const size = sizeOf(child, state);
    if (pos < start + size) {
      if (child instanceof Y.XmlText) return { type: child, index: pos - start };
      if (state.schema.nodes[child.nodeName]?.isLeaf) return { type: parent, index };
      return locate(state, child, pos - start - 1);
    }
    start += size;
  }
  return null;
}

function encode(position: Y.RelativePosition): string {
  return btoa(String.fromCharCode(...Y.encodeRelativePosition(position)));
}

/** Null when the selection holds no character and no object. */
export function anchorSelection(state: EditorState, generation: number): AnchorDraft | null {
  // A selection of table cells has one range per cell.
  const { ranges } = state.selection;
  const from = Math.min(...ranges.map((range) => range.$from.pos));
  const to = Math.max(...ranges.map((range) => range.$to.pos));
  const range = from < to ? content(state.doc, from, to) : null;
  const fragment = ySyncPluginKey.getState(state)?.type as Y.XmlFragment | undefined;
  if (!range || !fragment) return null;
  const first = locate(state, fragment, range.from);
  const last = locate(state, fragment, range.to - 1);
  const quotedText = quoteBetween(state.doc, range);
  if (!first || !last || !quotedText) return null;
  return {
    anchor: {
      start: encode(Y.createRelativePositionFromTypeIndex(first.type, first.index, 0)),
      end: encode(Y.createRelativePositionFromTypeIndex(last.type, last.index + 1, -1)),
    },
    generation,
    quotedText,
  };
}

/** The range between the two positions now, or null when nothing stands between them. */
export function resolveAnchor(state: EditorState, anchor: Anchor): TextRange | null {
  const sync = ySyncPluginKey.getState(state);
  if (!sync?.binding) return null;
  try {
    const [from, to] = [anchor.start, anchor.end].map((value) => {
      const bytes = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
      return relativePositionToAbsolutePosition(
        sync.doc,
        sync.type,
        Y.decodeRelativePosition(bytes),
        sync.binding.mapping,
      );
    });
    if (from === null || to === null || from >= to || to > state.doc.content.size) return null;
    return content(state.doc, from, to) ? { from, to } : null;
  } catch {
    // Bytes of somebody's client that say nothing here.
    return null;
  }
}

/** Where a thread's text is now. Null means the thread is detached. */
export function findText(state: EditorState, thread: AnchorDraft, generationNow: number): TextRange | null {
  const range = resolveAnchor(state, thread.anchor);
  if (!range) return null;
  if (thread.generation !== generationNow && quoteBetween(state.doc, range) !== thread.quotedText) return null;
  return range;
}
