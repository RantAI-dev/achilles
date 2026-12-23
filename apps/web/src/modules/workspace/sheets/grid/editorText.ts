/** Keeping a caret and a half-typed composition in place while the text changes underneath. */

/** Sits selected in the idle textarea, so that Safari and Firefox fire `copy` and `cut`. */
export const PLACEHOLDER = '\u200B';

export const withoutPlaceholder = (text: string): string => text.split(PLACEHOLDER).join('');

/** The one stretch by which `after` differs from `before`, as positions in `before`. */
function change(before: string, after: string) {
  const short = Math.min(before.length, after.length);
  let from = 0;
  while (from < short && before[from] === after[from]) from++;
  let tail = 0;
  while (tail < short - from && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return { from, to: before.length - tail, insert: after.slice(from, after.length - tail) };
}

/** Where a caret of `before` lies in `after`: the same distance from the nearer end of the change. */
export function moveCaret(before: string, after: string, caret: number): number {
  if (before === after) return caret;
  const { from, to, insert } = change(before, after);
  const newTo = from + insert.length;
  if (caret >= to) return after.length - (before.length - caret);
  if (caret <= from) return caret;
  return caret - from <= to - caret ? Math.min(caret, newTo) : Math.max(from, newTo - (to - caret));
}

/**
 * What the input method has made of `base`, where it began at [from, to): what still stands before
 * that, and the composition.
 */
export function composedIn(base: string, from: number, to: number, value: string): { head: string; composed: string } {
  const head = base.slice(0, from);
  const tail = base.slice(to);
  if (value.length >= head.length + tail.length && value.startsWith(head) && value.endsWith(tail)) {
    return { head, composed: value.slice(head.length, value.length - tail.length) };
  }
  const typed = change(base, value);
  return { head: base.slice(0, typed.from), composed: typed.insert };
}

/**
 * Where the composition at [from, to) of `mine` goes in `theirs`, the parent's rewrite of `mine`:
 * what lies before and after it, and how much of `theirs` between the two is that composition.
 */
export function splitAtComposed(mine: string, from: number, to: number, theirs: string) {
  const split = (at: number, length: number) => ({ head: theirs.slice(0, at), tail: theirs.slice(at + length), length });
  // A change behind the composition leaves the start as it was, one before it leaves the end.
  const byStart = theirs.startsWith(mine.slice(0, to)) ? split(from, to - from) : null;
  const byEnd = theirs.endsWith(mine.slice(from)) ? split(theirs.length - (mine.length - from), to - from) : null;
  const found = byStart ?? byEnd;
  const other = byStart && byEnd;
  if (found && (!other || found.head + found.tail === other.head + other.tail)) return found;
  // It cannot be told, so theirs is kept whole and the composition added: a double letter can be
  // seen and repaired, a lost one cannot.
  // The place is where it would be had theirs been written without it, which may be the case.
  return split(moveCaret(mine.slice(0, from) + mine.slice(to), theirs, from), 0);
}
