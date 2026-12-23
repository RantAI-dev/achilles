// Others write while the paste of a cut waits for its rows to be added.
import { describe, expect, test } from 'bun:test';
import { act } from '@testing-library/react';
import { at, headless, type Headless } from './headless';
import type { Fill } from './support';

const CHANGED = 'The cut cells had changed, so they were pasted as a copy.';

/** So many rows that those a move adds at the end are written in parts. */
const tall: Fill = (model, sheet) => {
  model.actions.insertRows(sheet, 1, 3_600);
  model.actions.setCells(sheet, [[1, 1, 'one'], [2, 1, 'two'], [4_500, 1, 'last']]);
};

/** The cells of a column that hold something, with their rows. */
const column = (editor: Headless, col: number) =>
  Array.from({ length: editor.view().rowCount }, (_, i) => [i + 1, editor.stored(i + 1, col)]).filter(([, held]) => held !== undefined);

/** A1:A4500 is cut and pasted into column C of the last row. */
async function moving() {
  const editor = await headless(tall);
  const clip = editor.take('cut', at(1, 1, 4_500, 1));
  const end = editor.view().rowCount;
  await editor.paste(clip, end, 3);
  // The rows are still being added.
  expect(editor.waiting.length).toBe(1);
  return { ...editor, end };
}

describe('a move that waits for its rows', () => {
  test('moves the cells that were cut, also after another inserted a row above them', async () => {
    const editor = await moving();
    const { end, grace, sheet } = editor;
    await act(async () => void grace.actions.insertRows(sheet, 1, 1));
    await editor.release();
    expect(column(editor, 1)).toEqual([]);
    expect(column(editor, 3)).toEqual([[end + 1, 'one'], [end + 2, 'two'], [end + 4_500, 'last']]);
    expect(editor.texts()).toEqual([]);
  });

  test('pastes a copy when another changed a cut cell, as one step to undo', async () => {
    const editor = await moving();
    const { end, grace, sheet, controller } = editor;
    await act(async () => void grace.actions.setCells(sheet, [[2, 1, 'new']]));
    await editor.release();
    expect(column(editor, 1)).toEqual([[1, 'one'], [2, 'new'], [4_500, 'last']]);
    expect(column(editor, 3)).toEqual([[end, 'one'], [end + 1, 'two'], [end + 4_499, 'last']]);
    expect(editor.texts()).toEqual([CHANGED]);

    await act(async () => controller.undo());
    await editor.release();
    expect([editor.view().rowCount, column(editor, 3)]).toEqual([end, []]);
  });

  test('pastes a copy when another deleted a cut row', async () => {
    const editor = await moving();
    const { end, grace, sheet } = editor;
    await act(async () => void grace.actions.deleteRows(sheet, 2, 2));
    await editor.release();
    expect(column(editor, 1)).toEqual([[1, 'one'], [4_499, 'last']]);
    expect(column(editor, 3)).toEqual([[end - 1, 'one'], [end, 'two'], [end + 4_498, 'last']]);
    expect(editor.texts()).toEqual([CHANGED]);
  });
});
