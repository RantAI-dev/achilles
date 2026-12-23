// Every action as the first one on a new document, which until then reads as the seed.
import { describe, expect, test } from 'bun:test';
import type { ActionReturn, SheetActions, SheetModel } from '../types';
import { open } from './helpers';
import { workbookOf } from './workbookOf';

const area = { top: 1, left: 1, bottom: 2, right: 2 };

/** For each action a call, and whether it changes anything on the seed. */
const FIRST: Record<keyof SheetActions, [changes: boolean, call: (actions: SheetActions) => ActionReturn]> = {
  setCells: [true, (actions) => actions.setCells('s1', [[1, 1, 'x']])],
  setStyle: [true, (actions) => actions.setStyle('s1', area, { bold: true })],
  clearFormat: [false, (actions) => actions.clearFormat('s1', area)],
  insertRows: [true, (actions) => actions.insertRows('s1', 2, 1)],
  insertCols: [true, (actions) => actions.insertCols('s1', 2, 1)],
  deleteRows: [true, (actions) => actions.deleteRows('s1', 2, 3)],
  deleteCols: [true, (actions) => actions.deleteCols('s1', 2, 3)],
  resizeRows: [true, (actions) => actions.resizeRows('s1', 1, 2, 40)],
  resizeCols: [true, (actions) => actions.resizeCols('s1', 1, 2, 40)],
  hideRows: [true, (actions) => actions.hideRows('s1', 2, 2)],
  hideCols: [true, (actions) => actions.hideCols('s1', 2, 2)],
  showRows: [false, (actions) => actions.showRows('s1', 1, 2)],
  showCols: [false, (actions) => actions.showCols('s1', 1, 2)],
  merge: [true, (actions) => actions.merge('s1', area)],
  unmerge: [false, (actions) => actions.unmerge('s1', area)],
  freeze: [true, (actions) => actions.freeze('s1', 1, 1)],
  addSheet: [true, (actions) => actions.addSheet('Plan')],
  duplicateSheet: [true, (actions) => actions.duplicateSheet('s1', 'Copy')],
  renameSheet: [true, (actions) => actions.renameSheet('s1', 'Renamed')],
  deleteSheet: [false, (actions) => actions.deleteSheet('s1')],
  moveSheet: [false, (actions) => actions.moveSheet('s1', 0)],
  colorSheet: [true, (actions) => actions.colorSheet('s1', '#102030')],
  setSheetState: [false, (actions) => actions.setSheetState('s1', 'hidden')],
  moveCells: [false, (actions) => actions.moveCells('s1', area, 's1', 5, 5)],
};

/** The reading, and what `workbookOf` leaves out of it. */
const reading = (model: SheetModel) => ({ ...workbookOf(model), frozen: model.raw.order.map((id) => model.raw.sheets.get(id)?.frozenRows) });

describe('the first action on a new document', () => {
  for (const [name, [changes, call]] of Object.entries(FIRST)) {
    test(name, async () => {
      const { doc, model } = open();
      const before = reading(model);
      await call(model.actions);
      expect(reading(open({}, doc).model)).toEqual(reading(model));
      if (changes) expect(reading(model)).not.toEqual(before);
      // Refused or without effect: not even the seed is written.
      else expect(doc.store.clients.size).toBe(0);
    });
  }
});
