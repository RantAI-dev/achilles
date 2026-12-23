import { describe, expect, it } from 'bun:test';
import { HeldStructure } from '../heldStructure';
import type { SheetStructure } from '../types';
import { StandInText } from './support/standInText';

/** One sheet of ten rows with `above` more on top. */
function inserted(above: number): SheetStructure {
  const rows = [...Array.from({ length: above }, (_, n) => `new${above - n}`), ...Array.from({ length: 10 }, (_, n) => `r${n + 1}`)];
  const sheet = { state: 'visible' as const, frozenRows: 0, frozenCols: 0, rows, cols: ['c1'], deletedRows: [], deletedCols: [], rowProps: [], colProps: [], merges: [] };
  return { book: { order: ['s1'], styles: [], names: [] }, sheets: [['s1', sheet]] };
}

/** `=A2` is open while a row comes in, then a new edit begins, then a second row comes in. */
function second(text: string, shown: boolean) {
  const functions = new StandInText();
  functions.setStructure(inserted(0));
  const held = new HeldStructure();
  held.begin('=A2', false);
  held.add(inserted(1), '=A2', 3);
  held.begin(text, shown);
  held.add(inserted(2), text, text.length);
  return held.release(functions, 's1', { text, caret: text.length, opened: shown ? text : null });
}

describe('an edit that begins while changes are held', () => {
  it('follows only the later ones when it is typed, also when it reads as the last one did', () => {
    expect(second('=A2', false).text).toBe('=A3');
  });

  it('follows all of them when the text functions showed it, as the text it opened with does', () => {
    const { text, opened } = second('=A9', true);
    expect(text).toBe('=A11');
    expect(opened).toBe('=A11');
  });
});
