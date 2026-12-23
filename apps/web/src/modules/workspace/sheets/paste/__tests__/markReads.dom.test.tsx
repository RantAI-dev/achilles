// What a write of one's own costs while cells are cut.
import { describe, expect, test } from 'bun:test';
import { act } from '@testing-library/react';
import { at, headless } from './headless';

describe('the mark of a cut', () => {
  test('does not read the cut cells again for a write elsewhere', async () => {
    const editor = await headless((model, sheet) => model.actions.setCells(sheet, [[1, 1, 'one'], [2, 1, 'two']]));
    const { sheet } = editor;
    editor.take('cut', at(1, 1, 2, 1));
    const source = [1, 2].map((row) => `${editor.view().rowAt(row)}:${editor.view().colAt(1)}`);
    const cells = editor.workbook.model.raw.sheets.get(sheet)!.cells as Map<string, unknown>;
    const get = cells.get;
    let reads = 0;
    cells.get = (key: string) => {
      if (source.includes(key)) reads += 1;
      return get.call(cells, key);
    };
    const { actions } = editor.workbook.model;
    await act(async () => void actions.setCells(sheet, [[10, 10, 'far']]));
    await act(async () => void actions.resizeCols(sheet, 5, 5, 200));
    await act(async () => void actions.resizeRows(sheet, 1, 1, 40));
    expect(reads).toBe(0);
    expect(editor.clipboard.marked!() === null).toBe(false);

    await act(async () => void actions.setCells(sheet, [[2, 1, 'new']]));
    expect(editor.clipboard.marked!() === null).toBe(true);
  });

  test('ends when another person changes or merges the cut cells, and not for a row above them', async () => {
    for (const change of ['cell', 'merge'] as const) {
      const editor = await headless((model, sheet) => model.actions.setCells(sheet, [[1, 1, 'one'], [2, 1, 'two']]));
      const { grace, sheet } = editor;
      editor.take('cut', at(1, 1, 2, 1));
      await act(async () => void grace.actions.insertRows(sheet, 1, 1));
      expect(editor.clipboard.marked!()).toEqual(at(2, 1, 3, 1));
      await act(async () => void (change === 'cell' ? grace.actions.setCells(sheet, [[3, 1, 'new']]) : grace.actions.merge(sheet, at(2, 1, 3, 1))));
      expect(editor.clipboard.marked!() === null).toBe(true);
    }
  });
});
