// A move that stops half-way, after the model has written a part of it.
import { describe, expect, test } from 'bun:test';
import { at, headless, type Headless } from './headless';
import type { Fill } from './support';

const CALLED_OFF = 'The cut was called off, so the cells were pasted as a copy.';

/** So many cells that their move is written in parts. */
const block: Fill = (model, sheet) => {
  for (const first of [1, 151]) {
    const cells = Array.from({ length: 3_000 }, (_, i) => [first + Math.floor(i / 20), (i % 20) + 1] as const);
    model.actions.setCells(sheet, cells.map(([row, col]) => [row, col, `${row}.${col}`]));
  }
};

const filledIn = (editor: Headless, from: number, to: number) => {
  let count = 0;
  for (let row = from; row <= to; row += 1) {
    for (let col = 1; col <= 20; col += 1) if (editor.stored(row, col) !== undefined) count += 1;
  }
  return count;
};

describe('a move that stops half-way', () => {
  test.each([
    ['before the source is touched', false],
    ['while the source is cleared', true],
  ])('ends the cut, %s', async (_when, clearing) => {
    const editor = await headless(block);
    const clip = editor.take('cut', at(1, 1, 300, 20));
    await editor.paste(clip, 400, 1);
    for (let n = 0; clearing && editor.stored(1, 1) !== undefined && n < 100; n += 1) await editor.step();
    expect(editor.waiting.length).toBe(1);
    // Its own writes are no change of what was cut.
    expect(editor.clipboard.marked!() === null).toBe(false);
    editor.stop();
    await editor.release();
    editor.goOn();
    expect(editor.texts().map((text) => text.startsWith('Only a part was done'))).toEqual([true]);
    expect(editor.clipboard.marked!() === null).toBe(true);
    const left = filledIn(editor, 1, 300);

    await editor.paste(clip, 700, 1);
    await editor.release();
    expect(editor.texts().slice(1)).toEqual([CALLED_OFF]);
    expect([editor.stored(700, 1), editor.stored(999, 20), filledIn(editor, 700, 999)]).toEqual(['1.1', '300.20', 6_000]);
    // A copy takes nothing away.
    expect(filledIn(editor, 1, 300)).toBe(left);
  });
});
