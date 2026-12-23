/**
 * The changes of structure an open edit has not followed yet, while the text functions load or an
 * input method composes. A reference follows every change that came after it was typed and none
 * that came before, so each one keeps how many changes it was typed after.
 */
import type { SheetStructure, SheetText } from './types';

/** Strings are stepped over; the group is a run that can hold a reference, sheet name and range and all. */
const RUN = /"(?:[^"]|"")*"?|((?:'(?:[^']|'')*'?|[^\s+\-*/^&=<>,;(){}%"'])+)/g;

interface Reference {
  at: number;
  text: string;
}

function referencesIn(formula: string): Reference[] {
  return [...formula.matchAll(RUN)].flatMap((match) => {
    let text: string | undefined = match[1];
    if (text === undefined) return [];
    // A function's name is not a reference, also behind the colon of a range.
    if (/^\s*\(/.test(formula.slice(match.index + text.length))) text = text.slice(0, Math.max(text.lastIndexOf(':'), 0));
    return text ? [{ at: match.index, text }] : [];
  });
}

export interface Texts {
  /** The typed formula, or null when it is left as it is. */
  text: string | null;
  caret: number;
  /** The formula the edit opened with, or null likewise. */
  opened: string | null;
}

export class HeldStructure {
  private changes: SheetStructure[] = [];
  private seen = '';
  /** For each reference of `seen`, how many held changes it was typed after. */
  private ages: number[] = [];

  get pending(): boolean {
    return this.changes.length > 0;
  }

  /** Notes what is typed: a reference in what the old and new text share at either end keeps its age. */
  typed(next: string): void {
    const before = referencesIn(this.seen);
    const shorter = Math.min(this.seen.length, next.length);
    let head = 0;
    while (head < shorter && this.seen[head] === next[head]) head += 1;
    let tail = 0;
    while (tail < shorter - head && this.seen[this.seen.length - 1 - tail] === next[next.length - 1 - tail]) tail += 1;
    this.ages = referencesIn(next).map(({ at, text }) => {
      const was = at + text.length <= head ? at : at >= next.length - tail ? at - next.length + this.seen.length : -1;
      const same = before.findIndex((old) => old.at === was && old.text === text);
      // One that is new or grew, also one typed in two parts, is as old as its last part.
      return same < 0 ? this.changes.length : (this.ages[same] ?? 0);
    });
    this.seen = next;
  }

  add(structure: SheetStructure, text: string): void {
    this.typed(text);
    // With nothing typed since the last change, the two move every reference as one.
    if (this.pending && !this.ages.includes(this.changes.length)) this.changes[this.changes.length - 1] = structure;
    else this.changes.push(structure);
  }

  /** Hands the changes to the text functions in order, moving before each the references older than it. */
  release(functions: SheetText, sheet: string, texts: Texts): Texts {
    let { text, caret, opened } = texts;
    this.changes.forEach((next, change) => {
      if (text !== null) ({ text, caret } = move(functions, sheet, text, caret, next, (index) => (this.ages[index] ?? 0) <= change));
      if (opened !== null) opened = move(functions, sheet, opened, 0, next, () => true).text;
      functions.setStructure(next);
    });
    this.changes = [];
    this.ages = [];
    return { text, caret, opened };
  }
}

function move(functions: SheetText, sheet: string, formula: string, caret: number, next: SheetStructure, older: (index: number) => boolean) {
  let text = formula;
  let at = caret;
  let shift = 0;
  referencesIn(formula).forEach((reference, index) => {
    if (!older(index)) return;
    // Alone, so that the text functions move this one and no younger one.
    const moved = functions.retarget(`=${reference.text}`, sheet, reference.text.length + 1, next).text.slice(1);
    const from = reference.at + shift;
    const to = from + reference.text.length;
    text = text.slice(0, from) + moved + text.slice(to);
    const grown = moved.length - reference.text.length;
    if (at >= to) at += grown;
    else if (at > from) at = Math.min(at, from + moved.length);
    shift += grown;
  });
  return { text, caret: at };
}
