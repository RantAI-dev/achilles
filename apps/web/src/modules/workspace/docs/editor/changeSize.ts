// What the binding writes for a change from one document to another, as JSON. It keeps equal blocks,
// goes into a changed block of the same type and writes any other block whole, so this does the same.
import { Mark, type Fragment, type Node } from '@tiptap/pm/model';

/**
 * The largest update this editor makes. The server takes frames of 1 MiB by default
 * (docs/realtime.md); a quarter stays free for what a frame adds and for what a count of JSON misses.
 */
export const MAX_UPDATE_BYTES = 768 * 1024;

/** What an update carries besides the content itself. */
const OVERHEAD_BYTES = 200;

const encoder = new TextEncoder();

export const bytesOf = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;

const onlyText = (node: Node): boolean => node.content.content.every((child) => child.isText);

/** The most an item that starts or ends a mark takes besides the mark itself. */
const FORMAT_BYTES = 24;

/** Each character, or what stands for another inline node: all a block writes besides its marks. */
const letters = (node: Node): string => node.textBetween(0, node.content.size, '', '\uffff');

/** Whether the two blocks differ in their marks alone. */
const marksOnly = (before: Node, after: Node): boolean =>
  before.content.size === after.content.size &&
  letters(before) === letters(after) &&
  after.content.content.every((child) => child.isText || before.content.content.some((old) => old.eq(child)));

/** What the binding writes for marks: the start and the end of each, for every run that changes. */
function markParts(before: Node, after: Node, into: unknown[]): void {
  after.forEach((child, from) => {
    if (!child.isText) return;
    const was: Node['marks'][] = [];
    before.nodesBetween(from, from + child.nodeSize, (old) => void was.push(old.marks));
    if (was.every((marks) => Mark.sameSet(marks, child.marks))) return;
    for (const mark of new Set([...was.flat(), ...child.marks])) {
      if (mark.isInSet(child.marks) && was.every((marks) => mark.isInSet(marks))) continue;
      // Padded to what the two items take besides it.
      into.push(mark.toJSON(), ' '.repeat(2 * FORMAT_BYTES));
    }
  });
}

/** The range of `to` that differs from `from`; both are inline content. */
function differing(from: Fragment, to: Fragment): [number, number] | null {
  const start = from.findDiffStart(to);
  if (start === null) return null;
  let { a, b } = from.findDiffEnd(to)!;
  // In "aa" to "aaa" the two ends are found on both sides of the start.
  const overlap = start - Math.min(a, b);
  if (overlap > 0) b += overlap;
  return [start, b];
}

/** Adds to `into` what `after` holds that has to be written where `before` stood. */
export function writtenParts(before: Node, after: Node, into: unknown[] = []): unknown[] {
  if (before === after || before.eq(after)) return into;
  if (before.type !== after.type) {
    into.push(after.toJSON());
    return into;
  }
  if (after.isTextblock) {
    if (!before.sameMarkup(after)) into.push(after.attrs);
    if (marksOnly(before, after)) markParts(before, after, into);
    // Another inline node splits the shared text, and what follows it is written anew.
    else if (!onlyText(before) || !onlyText(after)) into.push(after.toJSON());
    else {
      const range = differing(before.content, after.content);
      if (range) into.push(after.content.cut(...range).toJSON());
    }
    return into;
  }
  if (!before.sameMarkup(after)) into.push(after.attrs);
  const old = before.content.content;
  const now = after.content.content;
  const most = Math.min(old.length, now.length);
  let left = 0;
  while (left < most && (old[left] === now[left] || old[left].eq(now[left]))) left += 1;
  let right = 0;
  while (right < most - left && old[old.length - right - 1].eq(now[now.length - right - 1])) right += 1;
  const paired = old.length === now.length;
  for (let at = left; at < now.length - right; at += 1) {
    if (paired) writtenParts(old[at], now[at], into);
    else into.push(now[at].toJSON());
  }
  return into;
}

/** An upper bound for the update that changes `before` into `after`, counting what is written. */
export function writtenBytes(before: Node, after: Node): number {
  const parts = writtenParts(before, after);
  return (parts.length > 0 ? bytesOf(parts) : 0) + OVERHEAD_BYTES;
}
