/**
 * The changes of structure an open edit has not followed yet, while the text functions load or an
 * input method composes. A reference follows every change that came after it was typed and none
 * that came before: from the first change that found it whole in the text on.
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
  /** For each held change, the references that stood in the text when it came. */
  private stood: Set<string>[] = [];
  private seen = '';
  /** A number for each character of `seen` that it keeps for as long as it stays, wherever it moves. */
  private marks: number[] = [];
  private nextMark = 0;

  get pending(): boolean {
    return this.changes.length > 0;
  }

  /** A new edit takes nothing over from the last one. Its text is typed, or shown by the text functions. */
  begin(text: string, shown: boolean): void {
    this.seen = '';
    this.marks = [];
    this.typed(text, text.length);
    // What they show is written for the structure they hold, so it follows every change since.
    if (shown) for (const reference of this.standing(text)) this.stood[0]?.add(reference);
  }

  /** Notes what is typed. What lies behind the caret stayed, then what both texts begin with; the rest is new. */
  typed(next: string, caret: number): void {
    const { seen, marks } = this;
    const shorter = Math.min(seen.length, next.length);
    const behind = Math.min(shorter, Math.max(next.length - caret, 0));
    let tail = 0;
    while (tail < behind && seen[seen.length - 1 - tail] === next[next.length - 1 - tail]) tail += 1;
    let head = 0;
    while (head < shorter - tail && seen[head] === next[head]) head += 1;
    const fresh = Array.from({ length: next.length - head - tail }, () => this.nextMark++);
    this.marks = [...marks.slice(0, head), ...fresh, ...marks.slice(marks.length - tail)];
    this.seen = next;
  }

  add(structure: SheetStructure, text: string, caret: number): void {
    this.typed(text, caret);
    const standing = this.standing(text);
    const last = this.stood.at(-1);
    // With no reference typed since the last change, no structure in between is needed.
    if (last && standing.every((reference) => last.has(reference))) this.changes[this.changes.length - 1] = structure;
    else {
      this.changes.push(structure);
      this.stood.push(new Set(standing));
    }
  }

  /**
   * Hands the changes to the text functions in order. A reference moves from the structure it was typed
   * for straight to the last one, so that a row that was deleted and came back in between is no `#REF!`.
   */
  release(functions: SheetText, sheet: string, texts: Texts): Texts {
    let { text, caret, opened } = texts;
    const since = this.standing(text ?? '').map((reference) => this.stood.findIndex((stood) => stood.has(reference)));
    const last = this.changes[this.changes.length - 1];
    if (opened !== null && last) opened = move(functions, sheet, opened, 0, last, () => true).text;
    this.changes.forEach((next, change) => {
      if (text !== null) ({ text, caret } = move(functions, sheet, text, caret, last, (index) => since[index] === change));
      functions.setStructure(next);
    });
    this.changes = [];
    this.stood = [];
    return { text, caret, opened };
  }

  /** The references of the text that was typed last, each by the marks of its characters. */
  private standing(text: string): string[] {
    return referencesIn(text).map((reference) => this.marks.slice(reference.at, reference.at + reference.text.length).join());
  }
}

function move(functions: SheetText, sheet: string, formula: string, caret: number, next: SheetStructure, moves: (index: number) => boolean) {
  let text = formula;
  let at = caret;
  let shift = 0;
  referencesIn(formula).forEach((reference, index) => {
    if (!moves(index)) return;
    // Alone, so that the text functions move this one and no other.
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
