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
      const result = await call(model.actions);
      expect(reading(open({}, doc).model)).toEqual(reading(model));
      if (changes) {
        // Accepted on the stand-in, and not refused when it is planned again after the seed.
        expect(result).toMatchObject({ done: true });
        expect(reading(model)).not.toEqual(before);
      }
      // Refused or without effect: not even the seed is written.
      else expect(doc.store.clients.size).toBe(0);
    });
  }
});

/** For each action a call that the model refuses. */
const REFUSED: Record<keyof SheetActions, (actions: SheetActions) => ActionReturn> = {
  setCells: (actions) => actions.setCells('s1', [[0, 1, 'x']]),
  setStyle: (actions) => actions.setStyle('s1', area, { size: 0 }),
  clearFormat: (actions) => actions.clearFormat('gone', area),
  insertRows: (actions) => actions.insertRows('s1', 1, 199_001),
  insertCols: (actions) => actions.insertCols('s1', 1, 16_359),
  deleteRows: (actions) => actions.deleteRows('s1', 3, 2),
  deleteCols: (actions) => actions.deleteCols('s1', 0, 2),
  resizeRows: (actions) => actions.resizeRows('s1', 1, 1, -1),
  resizeCols: (actions) => actions.resizeCols('s1', 1, 27, 40),
  hideRows: (actions) => actions.hideRows('s1', 1, 1_001),
  hideCols: (actions) => actions.hideCols('gone', 1, 1),
  showRows: (actions) => actions.showRows('s1', 2, 1),
  showCols: (actions) => actions.showCols('s1', 0, 1),
  merge: (actions) => actions.merge('s1', { top: 1, left: 1, bottom: 1, right: 1 }),
  unmerge: (actions) => actions.unmerge('s1', { top: 1, left: 1, bottom: 1_001, right: 1 }),
  freeze: (actions) => actions.freeze('s1', -1, 0),
  addSheet: (actions) => actions.addSheet(''),
  duplicateSheet: (actions) => actions.duplicateSheet('gone', 'Copy'),
  renameSheet: (actions) => actions.renameSheet('s1', 'a/b'),
  deleteSheet: (actions) => actions.deleteSheet('s1'),
  moveSheet: (actions) => actions.moveSheet('s1', 1),
  colorSheet: (actions) => actions.colorSheet('s1', 'blue'),
  setSheetState: (actions) => actions.setSheetState('s1', 'hidden'),
  moveCells: (actions) => actions.moveCells('s1', area, 's1', 1_000, 26),
};

describe('a refused first action on a new document', () => {
  for (const [name, call] of Object.entries(REFUSED)) {
    test(`${name} writes nothing`, async () => {
      const { doc, model } = open();
      let updates = 0;
      doc.on('update', () => (updates += 1));
      expect(await call(model.actions)).toHaveProperty('refused');
      expect([updates, doc.store.clients.size, model.canUndo]).toEqual([0, 0, false]);
    });
  }
});
