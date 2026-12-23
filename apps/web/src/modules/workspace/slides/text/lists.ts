// The commands on paragraphs: lists, levels, alignment and spacing.
import type { Node } from '@tiptap/pm/model';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import type { TextRules } from '../model/deckModel';
import { numberParagraphs } from '../model/numbering';
import type { Align, ListKind, Numbering } from '../model/styleValues';
import { lookOf } from './look';

type Attrs = Readonly<Record<string, unknown>>;
export type TextCommand = (state: EditorState, dispatch?: (tr: Transaction) => void) => boolean;

/** Half an inch, as far as PowerPoint moves a level. */
const STEP = 457_200;
const HANGING: Record<ListKind, number> = { none: 0, bullet: 285_750, number: 342_900 };
const TOP_LEVEL = 8;

export interface Place { node: Node; pos: number; index: number }

export function chosen(state: EditorState): Place[] {
  const { from, to } = state.selection;
  const found: Place[] = [];
  state.doc.forEach((node, pos, index) => {
    if (pos < to && pos + node.nodeSize > from) found.push({ node, pos, index });
  });
  return found;
}

export const listOf = (rules: TextRules, attrs: Attrs): ListKind => rules.paragraph(attrs).list;

/** The space of a sign where no level style gives one, or a bullet would stand on its text. */
function room(rules: TextRules, attrs: Attrs): { indent: number | null; hanging: number | null } {
  const kind = listOf(rules, attrs);
  const given = rules.paragraph({ ...attrs, indent: null, hanging: null });
  if (kind === 'none' || given.style.hanging > 0) return { indent: null, hanging: null };
  return { indent: HANGING[kind] + given.style.level * STEP, hanging: HANGING[kind] };
}

/** `attrs` changed to another list or level. An indent the person or a file set stays. */
function relisted(rules: TextRules, attrs: Attrs, change: Attrs): Attrs {
  const next = { ...attrs, ...change };
  const was = room(rules, attrs);
  const ours = (attrs.indent ?? null) === was.indent && (attrs.hanging ?? null) === was.hanging;
  const none = (attrs.indent ?? null) === null && (attrs.hanging ?? null) === null;
  return ours || none ? { ...next, ...room(rules, next) } : next;
}

/** `null` where the level style says the same. */
function listValue(rules: TextRules, attrs: Attrs, kind: ListKind): ListKind | null {
  return listOf(rules, { ...attrs, list: null }) === kind ? null : kind;
}

const off = (rules: TextRules, attrs: Attrs): Attrs =>
  relisted(rules, attrs, { list: listValue(rules, attrs, 'none'), bullet: null, numbering: null, start: null });

/** The numbering of the list that a paragraph at `index` on `level` goes on with (R10). */
function above(doc: Node, rules: TextRules, index: number, level: number): Attrs | null {
  for (let at = index - 1; at >= 0; at -= 1) {
    const { attrs } = doc.child(at);
    const found = rules.paragraph(attrs);
    if (found.style.level < level) return null;
    if (found.style.level === level) return found.list === 'number' ? { numbering: attrs.numbering, start: attrs.start } : null;
  }
  return null;
}

/** The places of the paragraphs of the whole lists that the selection touches. */
function wholeLists(state: EditorState, rules: TextRules): Place[] {
  const all: Place[] = [];
  state.doc.forEach((node, pos, index) => void all.push({ node, pos, index }));
  const read = all.map(({ node }) => rules.paragraph(node.attrs));
  const numbers = numberParagraphs(
    read.map(({ style, list, numbering, start }) => ({ level: style.level, list, numbering: numbering as Numbering, start })),
  );
  const first: number[] = [];
  read.forEach(({ style, start }, at) => {
    if (numbers[at] === null || numbers[at] === start) return void first.push(at);
    let before = at - 1;
    while (read[before].style.level !== style.level) before -= 1;
    first.push(first[before]);
  });
  const touched = new Set(chosen(state).filter(({ index }) => numbers[index] !== null).map(({ index }) => first[index]));
  return all.filter(({ index }) => numbers[index] !== null && touched.has(first[index]));
}

function setAttrs(tr: Transaction, pos: number, before: Attrs, after: Attrs): void {
  for (const [name, value] of Object.entries(after)) {
    if ((value ?? null) !== (before[name] ?? null)) tr.setNodeAttribute(pos, name, value ?? null);
  }
}

const each =
  (change: (rules: TextRules, place: Place, tr: Transaction) => Attrs, which: (state: EditorState, rules: TextRules) => Place[] = chosen): TextCommand =>
  (state, dispatch) => {
    const { rules } = lookOf(state);
    const { tr } = state;
    const places = which(state, rules);
    // An attribute moves nothing, so every place stays true. `tr.doc` holds the changes before this one.
    for (const place of places) setAttrs(tr, place.pos, place.node.attrs, change(rules, place, tr));
    if (tr.docChanged) dispatch?.(tr.setStoredMarks(state.storedMarks).scrollIntoView());
    return places.length > 0;
  };

export const setAlign = (align: Align): TextCommand =>
  each((rules, { node: { attrs } }) => ({ ...attrs, align: rules.paragraph({ ...attrs, align: null }).style.align === align ? null : align }));

/** In 1/1000 of a percent of a line. */
export const setLineSpacing = (lineSpacing: number): TextCommand => each((_, { node: { attrs } }) => ({ ...attrs, lineSpacing }));

/** The sign of the selected paragraphs; asked for what they all have, it takes the sign away. */
export const setList = (kind: 'bullet' | 'number'): TextCommand => (state, dispatch) => {
  const { rules } = lookOf(state);
  const has = chosen(state).every(({ node }) => listOf(rules, node.attrs) === kind);
  return each((_, { node: { attrs }, index }, tr) => {
    if (has) return off(rules, attrs);
    const { level } = rules.paragraph(attrs).style;
    const from = kind === 'number' ? above(tr.doc, rules, index, level) : null;
    return relisted(rules, attrs, { list: listValue(rules, attrs, kind), bullet: null, numbering: null, start: null, ...from });
  })(state, dispatch);
};

export const setNumbering = (numbering: Numbering): TextCommand => each((_, { node: { attrs } }) => ({ ...attrs, numbering }), wholeLists);

/** Written on every paragraph of the list, as W10 asks. */
export const setStart = (start: number): TextCommand => each((_, { node: { attrs } }) => ({ ...attrs, start: start === 1 ? null : start }), wholeLists);

export const moveLevel =
  (by: 1 | -1): TextCommand =>
  (state, dispatch) =>
    each((rules, { node: { attrs }, index }, tr) => {
      const before = rules.paragraph(attrs).style.level;
      const level = Math.min(TOP_LEVEL, Math.max(0, before + by));
      if (level === before) return attrs;
      const next = { ...attrs, level: level || null };
      const from = listOf(rules, next) === 'number' ? above(tr.doc, rules, index, level) : null;
      return relisted(rules, attrs, { level: level || null, start: null, ...from });
    })(state, dispatch);

/** Tab moves the level only in a list; elsewhere the key is the screen's. */
export const tab =
  (by: 1 | -1): TextCommand =>
  (state, dispatch) => {
    const { rules } = lookOf(state);
    if (!chosen(state).some(({ node }) => listOf(rules, node.attrs) !== 'none')) return false;
    moveLevel(by)(state, dispatch);
    return true;
  };

export const clearParagraph: TextCommand = each((_, { node: { attrs } }) => ({
  ...attrs, align: null, lineSpacing: null, spaceBefore: null, spaceAfter: null,
}));

/** A new paragraph with all attributes of this one; in an empty item it ends the list. */
export const enter: TextCommand = (state, dispatch) => {
  const { $from, empty } = state.selection;
  const { rules } = lookOf(state);
  if (empty && $from.parent.content.size === 0 && listOf(rules, $from.parent.attrs) !== 'none') {
    return each((_, { node }) => off(rules, node.attrs))(state, dispatch);
  }
  const marks = state.storedMarks ?? $from.marks();
  const tr = state.tr.deleteSelection();
  tr.split(tr.selection.from).ensureMarks(marks);
  dispatch?.(tr.scrollIntoView());
  return true;
};

/** At the start of a paragraph: first its sign goes, then its level, then it joins the one before. */
export const backspace: TextCommand = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parentOffset > 0) return false;
  const { rules } = lookOf(state);
  const { attrs } = $from.parent;
  if (listOf(rules, attrs) !== 'none') return each(() => off(rules, attrs))(state, dispatch);
  return rules.paragraph(attrs).style.level > 0 && moveLevel(-1)(state, dispatch);
};
