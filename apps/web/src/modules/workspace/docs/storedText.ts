// The unsent text the tab holds, checked before anything draws it: it is data of an earlier page,
// which may be broken. It loads at start, so nothing here may import yjs or Tiptap.
import type { PmNode } from '../../../lib/docCodec';
import type { UnsentText } from '../../../lib/docSync/types';
import { createUnsentTextStore, earlierPageText, tabStorage } from '../../../lib/docSync/unsentText';
import { isAllowedUrl } from './editor/attributeRules';

export interface StoredText {
  /** As stored: the store finds an entry again by what it holds. */
  entry: UnsentText;
  /** What of it can be drawn. */
  blocks: PmNode[];
}

const NODES = new Set(
  'paragraph text heading blockquote bulletList orderedList listItem taskList taskItem codeBlock horizontalRule hardBreak table tableRow tableHeader tableCell mention image'.split(
    ' ',
  ),
);
const MARKS = new Set(['bold', 'italic', 'strike', 'underline', 'code', 'link']);
const BLOB_SRC = /^\/v1\/blobs\/[0-9a-f-]+$/;
/** Deeper than the server takes, and far from the depth that would end the call stack. */
const MAX_DEPTH = 64;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function drawableMark(mark: unknown): NonNullable<PmNode['marks']>[number] | null {
  if (!isRecord(mark) || typeof mark.type !== 'string' || !MARKS.has(mark.type)) return null;
  const attrs = isRecord(mark.attrs) ? mark.attrs : {};
  if (mark.type === 'link' && !(typeof attrs.href === 'string' && isAllowedUrl(attrs.href))) return null;
  return { type: mark.type, attrs };
}

/** Only the values the renderer cannot take whatever they are. */
function drawableAttrs(type: string, attrs: Record<string, unknown>): Record<string, unknown> {
  if (type === 'heading') return { level: [1, 2, 3, 4, 5, 6].includes(attrs.level as number) ? attrs.level : 1 };
  if (Array.isArray(attrs.colwidth)) return { ...attrs, colwidth: attrs.colwidth.filter(Number.isFinite) };
  return attrs;
}

function drawable(value: unknown, depth: number): PmNode | null {
  if (depth > MAX_DEPTH || !isRecord(value) || typeof value.type !== 'string' || !NODES.has(value.type)) return null;
  const { type } = value;
  const attrs = drawableAttrs(type, isRecord(value.attrs) ? value.attrs : {});
  if (type === 'image' && !(typeof attrs.src === 'string' && BLOB_SRC.test(attrs.src))) return null;
  const node: PmNode = { type, attrs };
  if (type === 'text') {
    if (typeof value.text !== 'string') return null;
    node.text = value.text;
  }
  if (Array.isArray(value.marks)) node.marks = value.marks.map(drawableMark).filter((mark) => mark !== null);
  if (Array.isArray(value.content)) node.content = drawableList(value.content, depth + 1);
  return node;
}

const drawableList = (nodes: unknown[], depth: number): PmNode[] =>
  nodes.map((node) => drawable(node, depth)).filter((node) => node !== null);

/** Newest first, without the entries that hold nothing to show. */
const checked = (entries: UnsentText[]): StoredText[] =>
  entries
    .filter((entry) => !Number.isNaN(new Date(entry.savedAt).getTime()))
    .map((entry) => ({ entry, blocks: drawableList(entry.blocks, 0) }))
    .filter((stored) => stored.blocks.length > 0)
    .sort((a, b) => b.entry.savedAt - a.entry.savedAt);

/** Everything the tab holds of one person, also what this page is still saving. */
export const storedText = (userId: string): StoredText[] =>
  checked(createUnsentTextStore(tabStorage()).list(userId));

/** What earlier pages of the tab left of one person. */
export const earlierText = (userId: string): StoredText[] => checked(earlierPageText(tabStorage(), userId));

export function discardText(entry: UnsentText): void {
  createUnsentTextStore(tabStorage()).discard(entry);
}

export function discardAllText(userId: string): void {
  const store = createUnsentTextStore(tabStorage());
  for (const entry of store.list(userId)) store.discard(entry);
}
