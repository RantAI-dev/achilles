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

/** What was typed since `base` (giving `mine`), applied to `theirs`. */
export function mergeEdits(base: string, mine: string, theirs: string): string {
  const typed = change(base, mine);
  return (
    theirs.slice(0, moveCaret(base, theirs, typed.from)) + typed.insert + theirs.slice(moveCaret(base, theirs, typed.to))
  );
}

/** `theirs` without the composition it may already hold, so that merging does not double it. */
export function withoutComposed(base: string, mine: string, theirs: string): string {
  const { from, to, insert } = change(base, mine);
  const at = insert ? theirs.lastIndexOf(insert) : -1;
  return at < 0 ? theirs : theirs.slice(0, at) + base.slice(from, to) + theirs.slice(at + insert.length);
}
