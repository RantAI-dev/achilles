// The resize of a header drag whose rows change while it is written.
import { expect, test } from 'bun:test';
import { act } from '@testing-library/react';
import { at, headless } from '../../paste/__tests__/headless';
import type { SheetActions } from '../../model/types';
import { holdLines, resizeHeld } from '../heldLines';

test('resizes all the rows it took when two groups of them come together meanwhile', async () => {
  const editor = await headless();
  const { controller, workbook, grace, sheet } = editor;
  editor.select(at(2, 1));
  const held = holdLines(controller, 'row', 2, 4);
  // Another row between them makes two groups: 2, and 4 to 5.
  await act(async () => void grace.actions.insertRows(sheet, 3, 1));

  const { model } = workbook;
  const oneStep = model.oneStep.bind(model);
  let calls = 0;
  model.oneStep = () => {
    const step = oneStep();
    const resizeRows: SheetActions['resizeRows'] = (...args) => {
      const result = step.resizeRows(...args);
      calls += 1;
      if (calls === 1) grace.actions.deleteRows(sheet, 3, 3);
      return result;
    };
    return { ...step, resizeRows };
  };
  await act(async () => resizeHeld(controller, held, 60));
  await editor.release();
  expect([1, 2, 3, 4, 5].map((row) => editor.view().rowSize(row))).toEqual([undefined, 60, 60, 60, undefined]);
});
