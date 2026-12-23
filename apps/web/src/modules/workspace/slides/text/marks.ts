// The commands on the text itself: its marks and links.
import type { Mark, Node } from '@tiptap/pm/model';
import { Plugin, type EditorState, type Transaction } from '@tiptap/pm/state';
import type { ColorValue, LinkValue } from '../model/styleValues';
import { clearParagraph, type TextCommand } from './lists';
import { lookOf } from './look';

export type Toggle = 'bold' | 'italic' | 'underline' | 'strike';

interface Piece { node: Node; from: number; to: number; parent: Node }

/** The selected text, cut at the ends of the selection. */
export function pieces(state: EditorState, from = state.selection.from, to = state.selection.to): Piece[] {
  const found: Piece[] = [];
  state.doc.nodesBetween(from, to, (node, pos, parent) => {
    if (!node.isText) return;
    const piece = { node, from: Math.max(from, pos), to: Math.min(to, pos + node.nodeSize), parent: parent! };
    if (piece.from < piece.to) found.push(piece);
  });
  return found;
}

export const typedMarks = (state: EditorState): readonly Mark[] => state.storedMarks ?? state.selection.$from.marks();

const send = (tr: Transaction, dispatch?: (tr: Transaction) => void): true => {
  if (tr.docChanged || tr.storedMarksSet) dispatch?.(tr);
  return true;
};

/** Gives each piece `change(its marks)`; without a selection, what is typed next. */
function remark(change: (marks: readonly Mark[], paragraph: Node, tr: Transaction) => readonly Mark[]): TextCommand {
  return (state, dispatch) => {
    const { tr } = state;
    if (state.selection.empty) return send(tr.setStoredMarks(change(typedMarks(state), state.selection.$from.parent, tr)), dispatch);
    for (const { node, from, to, parent } of pieces(state)) rewrite(tr, from, to, node.marks, change(node.marks, parent, tr));
    return send(tr, dispatch);
  };
}

function rewrite(tr: Transaction, from: number, to: number, before: readonly Mark[], after: readonly Mark[]): void {
  for (const mark of before) if (!mark.isInSet(after) && !after.some(({ type }) => type === mark.type)) tr.removeMark(from, to, mark);
  for (const mark of after) if (!mark.isInSet(before)) tr.addMark(from, to, mark);
}

export function isOn(state: EditorState, name: Toggle): boolean {
  const { rules } = lookOf(state);
  const on = (marks: readonly Mark[], paragraph: Node) =>
    rules.run(paragraph.attrs, Object.fromEntries(marks.map((mark) => [mark.type.name, mark.attrs])))[name];
  const found = pieces(state);
  if (state.selection.empty || found.length === 0) return on(typedMarks(state), state.selection.$from.parent);
  return found.every(({ node, parent }) => on(node.marks, parent));
}

/** On or off for the whole selection. A mark is written only where the level style says otherwise. */
export const toggle =
  (name: Toggle): TextCommand =>
  (state, dispatch) => {
    const { rules } = lookOf(state);
    const want = !isOn(state, name);
    return remark((marks, paragraph, { doc }) => {
      const type = doc.type.schema.marks[name];
      const bare = type.removeFromSet(marks);
      return rules.paragraph(paragraph.attrs).base[name] === want ? bare : type.create(want ? {} : { off: true }).addToSet(bare);
    })(state, dispatch);
  };

const valued =
  (name: 'size' | 'font' | 'color') =>
  (value: number | string | ColorValue): TextCommand =>
    remark((marks, _, { doc }) => doc.type.schema.marks[name].create({ value }).addToSet(marks));

/** In 1/100 of a point. */
export const setSize: (size: number) => TextCommand = valued('size');
export const setFont: (font: string) => TextCommand = valued('font');
export const setColor: (color: ColorValue) => TextCommand = valued('color');

const LINK_COLOR: ColorValue = { c: 'hlink' };
/** The look that a link brings and takes away again. */
const dress = (state: EditorState) => [state.schema.marks.underline.create({}), state.schema.marks.color.create({ value: LINK_COLOR })];

const linkIn = (node: Node | null | undefined) => node?.marks.find(({ type }) => type.name === 'link');

/** The link around the caret, over all the runs that hold it. */
export function linkAround(state: EditorState): { from: number; to: number; link: Mark } | null {
  const { $from } = state.selection;
  const { parent } = $from;
  const at = $from.index() - ($from.textOffset === 0 && !linkIn(parent.maybeChild($from.index())) ? 1 : 0);
  const link = linkIn(parent.maybeChild(at));
  if (!link) return null;
  const same = (index: number) => {
    const node = parent.maybeChild(index);
    return !!node && link.isInSet(node.marks);
  };
  let [first, last] = [at, at];
  while (same(first - 1)) first -= 1;
  while (same(last + 1)) last += 1;
  let from = $from.start();
  for (let index = 0; index < first; index += 1) from += parent.child(index).nodeSize;
  let to = from;
  for (let index = first; index <= last; index += 1) to += parent.child(index).nodeSize;
  return { from, to, link };
}

/** Links the selection, the link around the caret, or else the address itself, written there. */
export const setLink =
  (value: LinkValue): TextCommand =>
  (state, dispatch) => {
    const { tr, selection } = state;
    const link = state.schema.marks.link.create({ ...value });
    const range = selection.empty ? linkAround(state) : selection;
    if (!range) {
      if (!('href' in value)) return false;
      const marks = [link, ...dress(state)].reduce((set, mark) => mark.addToSet(set), typedMarks(state));
      return send(tr.replaceSelectionWith(state.schema.text(value.href, marks), false).setStoredMarks(typedMarks(state)), dispatch);
    }
    for (const { node, from, to } of pieces(state, range.from, range.to)) {
      // A link that only goes elsewhere keeps the look the person gave it.
      for (const mark of linkIn(node) ? [link] : [link, ...dress(state)]) tr.addMark(from, to, mark);
    }
    return send(tr, dispatch);
  };

export const removeLink: TextCommand = (state, dispatch) => {
  const { tr, selection } = state;
  const range = selection.empty ? linkAround(state) : selection;
  for (const { node, from, to } of range ? pieces(state, range.from, range.to) : []) {
    const link = linkIn(node);
    if (link) for (const mark of [link, ...dress(state)]) tr.removeMark(from, to, mark);
  }
  return send(tr, dispatch);
};

/** Text and paragraphs as their level style has them. Links, lists and levels are no formatting. */
export const clearFormatting: TextCommand = (state, dispatch) => {
  let { tr } = state;
  clearParagraph(state, (made) => void (tr = made));
  if (state.selection.empty) tr.setStoredMarks([]);
  for (const { node, from, to } of state.selection.empty ? [] : pieces(state)) {
    const kept = linkIn(node) ? dress(state) : [];
    for (const mark of node.marks) if (mark.type.name !== 'link' && !mark.isInSet(kept)) tr.removeMark(from, to, mark);
  }
  return send(tr, dispatch);
};

/** Words typed after a link do not look like one: its look ends with it. */
export const linkEnd = () =>
  new Plugin({
    appendTransaction(transactions, _old, state) {
      const { $from, empty } = state.selection;
      if (!empty || state.storedMarks || !transactions.some((tr) => tr.selectionSet || tr.docChanged)) return null;
      const link = linkIn($from.nodeBefore);
      if (!link || link.isInSet($from.nodeAfter?.marks ?? [])) return null;
      return state.tr.setStoredMarks(dress(state).reduce((set, mark) => mark.removeFromSet(set), $from.marks()));
    },
  });
