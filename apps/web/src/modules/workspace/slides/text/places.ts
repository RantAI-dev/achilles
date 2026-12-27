// How many separate places of one paragraph a change writes. The binding writes a text over the one
// that stood there, piece by piece, so this pairs paragraphs and texts in the order it does.
import { Fragment, Mark, type Node } from '@tiptap/pm/model';
import * as Y from 'yjs';

/** How many items are the same at the start and, of the rest, at the end; `spare` are never counted. */
export function sameEnds<T>(before: ArrayLike<T>, after: ArrayLike<T>, same = (a: T, b: T) => a === b, spare = 0): [start: number, end: number] {
  const most = Math.min(before.length, after.length);
  let start = 0;
  while (start < most && same(before[start], after[start])) start += 1;
  let end = 0;
  while (start + end + spare < most && same(before[before.length - 1 - end], after[after.length - 1 - end])) end += 1;
  return [start, end];
}

/** What is left of both when the same items at both ends are passed over, as the binding does it. */
function changed<T>(before: readonly T[], after: readonly T[], same?: (a: T, b: T) => boolean): [old: readonly T[], made: readonly T[], from: number] {
  const [start, end] = sameEnds(before, after, same, 1);
  return [before.slice(start, before.length - end), after.slice(start, after.length - end), start];
}

/** Pieces of text in a row are one text in the shared document. */
function texts(paragraph: Node): Fragment[] {
  const found: Node[][] = [];
  paragraph.forEach((child) => {
    const last = found.at(-1);
    if (child.isText && last?.[0].isText) last.push(child);
    else found.push([child]);
  });
  return found.map((nodes) => Fragment.from(nodes));
}

/** The same of what is stored, where a text can also be without a letter. */
function storedTexts(stored: Y.XmlElement, paragraph: Node): Fragment[] {
  let to = 0;
  return stored.toArray().map((child) => {
    const from = to;
    to += child instanceof Y.XmlText ? child.length : 1;
    return paragraph.content.cut(from, to);
  });
}

const isText = ({ firstChild }: Fragment): boolean => !firstChild || firstChild.isText;

function inText(before: Fragment, after: Fragment): number {
  if (!isText(before) || !isText(after)) return before.eq(after) ? 0 : 1;
  const [was, is] = [before, after].map((text) => text.textBetween(0, text.size));
  const [start, end] = sameEnds(was, is);
  const [until, shift] = [is.length - end, was.length - is.length];
  const differing = (from: number, to: number, marks: readonly Mark[]) => {
    let found = 0;
    if (from < to) before.nodesBetween(from, to, (piece) => void (found += Mark.sameSet(piece.marks, marks) ? 0 : 1));
    return found;
  };
  let places = start + end < Math.max(was.length, is.length) ? 1 : 0;
  after.forEach(({ marks, nodeSize }, from) => {
    const to = from + nodeSize;
    places += differing(from, Math.min(to, start), marks) + differing(Math.max(from, until) + shift, to + shift, marks);
    // New letters get the marks of the letter before them, and then their own.
    if (from < until && to > start && (start > 0 ? differing(start - 1, start, marks) : marks.length) > 0) places += 1;
  });
  return places;
}

const alike = (a: Fragment, b: Fragment) => a.eq(b);

function inParagraph(before: readonly Fragment[], after: readonly Fragment[]): number {
  const [old, made] = changed(before, after, alike);
  let [left, right, places] = [0, 0, 0];
  while (left + right < Math.min(old.length, made.length)) {
    const [was, is] = [old[left], made[left]];
    const byRight = !(isText(was) && isText(is)) && !was.eq(is) && old[old.length - 1 - right].eq(made[made.length - 1 - right]);
    if (!byRight) places += inText(was, is);
    if (byRight) right += 1;
    else left += 1;
  }
  return places;
}

/** Whether the change writes more than `most` places in any one paragraph. */
export function overPlaces(body: Y.XmlFragment, before: Node, after: Node, most: number): boolean {
  const [old, made, first] = changed(before.content.content, after.content.content);
  // Each piece counts three times at the most.
  if (![...old, ...made].some(({ childCount }) => 6 * childCount > most)) return false;
  const was = old.map((paragraph, at) => {
    const stored = body.get(first + at);
    return stored instanceof Y.XmlElement ? storedTexts(stored, paragraph) : [];
  });
  const is = made.map(texts);
  const likeness = (a: number, b: number) => sameEnds(was[a], is[b], alike).reduce((sum, count) => sum + count);
  let [left, right] = [0, 0];
  while (left + right < Math.min(was.length, is.length)) {
    const [a, b] = [was.length - 1 - right, is.length - 1 - right];
    // Of a pair at each end the binding takes the one that is more alike.
    const byRight = likeness(left, left) < likeness(a, b);
    if ((byRight ? inParagraph(was[a], is[b]) : inParagraph(was[left], is[left])) > most) return true;
    if (byRight) right += 1;
    else left += 1;
  }
  return false;
}
