import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import cases from '@/lib/__tests__/fixtures/sheet-doc-cases.json';
import { createSheetModel } from '../sheetModel';
import { workbookOf, type Json } from './workbookOf';

interface Case {
  name: string;
  base: string | null;
  updates: string[];
  workbook: { sheets: Json[]; styles: Json; names: Json[] };
}

const bytes = (base64: string): Uint8Array => Uint8Array.from(Buffer.from(base64, 'base64'));
const CASES = (cases as unknown as { cases: Case[] }).cases;

/** What rules R8 and R9 change in an expected workbook. They belong to the engine. */
const ENGINE_RULES: Record<string, { names: string[]; arrays: [sheet: string, cell: string][] }> = {
  'reading rules': {
    names: ['s2', 's3', 's5', 's8'],
    arrays: [
      ['s1', '6:3'],
      ['s1', '7:2'],
      ['s1', '3:4'],
      ['s1', '2:2'],
      ['s1', '6:4'],
    ],
  },
};

function withoutEngineRules(name: string, workbook: Json): Json {
  const skip = ENGINE_RULES[name];
  if (!skip) return workbook;
  const copy = structuredClone(workbook) as { sheets: Json[] };
  for (const sheet of copy.sheets) {
    const id = sheet.id as string;
    if (skip.names.includes(id)) delete sheet.name;
    for (const [sheetId, cell] of skip.arrays) {
      const found = (sheet.cells as Record<string, { to?: string }>)[cell];
      if (sheetId === id && found) delete found.to;
    }
  }
  return copy as unknown as Json;
}

const editable = { editable: () => true };

describe('the committed cases of the codec', () => {
  for (const one of CASES) {
    test(`${one.name}: a model built from the whole document`, () => {
      const doc = new Y.Doc();
      if (one.base) Y.applyUpdate(doc, bytes(one.base));
      for (const update of one.updates) Y.applyUpdate(doc, bytes(update));
      const model = createSheetModel(doc, editable);
      expect(withoutEngineRules(one.name, workbookOf(model))).toEqual(withoutEngineRules(one.name, one.workbook as unknown as Json));
      model.destroy();
    });

    test(`${one.name}: a model that follows update by update`, () => {
      const doc = new Y.Doc();
      const model = createSheetModel(doc, editable);
      if (one.base) Y.applyUpdate(doc, bytes(one.base));
      // Read in between, so that caches built early are the ones that must follow.
      workbookOf(model);
      for (const update of one.updates) {
        Y.applyUpdate(doc, bytes(update));
        workbookOf(model);
      }
      expect(withoutEngineRules(one.name, workbookOf(model))).toEqual(withoutEngineRules(one.name, one.workbook as unknown as Json));
      model.destroy();
    });
  }
});

describe('what a view gives', () => {
  const reading = CASES.find((one) => one.name === 'every kind of content') as Case;
  const open = () => {
    const doc = new Y.Doc();
    if (reading.base) Y.applyUpdate(doc, bytes(reading.base));
    for (const update of reading.updates) Y.applyUpdate(doc, bytes(update));
    return createSheetModel(doc, editable);
  };

  test('tabs are the visible sheets, with their stored names', () => {
    expect(open().sheets()).toEqual([{ id: 's1', name: 'Main', color: '#1A2b3C', state: 'visible' }]);
  });

  test("a style is the cell's own, else the row's, else the column's", () => {
    const view = open().view('s1');
    expect(view.styleAt(1, 1)?.numFmt).toBe('#,##0.00');
    // Own empty style: the plain one, although row 2 has a style.
    expect(view.styleAt(2, 1)).toEqual({});
    expect(view.styleAt(2, 2)?.bold).toBe(true);
    expect(view.styleAt(3, 3)).toBeUndefined();
  });

  test('sizes and hidden lines are read by position', () => {
    const view = open().view('s1');
    expect(view.rowSize(2)).toBe(2500);
    expect(view.rowHidden(2)).toBe(true);
    expect(view.colSize(3)).toBe(0.5);
    expect(view.colHidden(5)).toBe(true);
    expect(view.rowSize(1)).toBeUndefined();
  });

  test('positions and ids go both ways', () => {
    const view = open().view('s1');
    expect([view.rowCount, view.colCount]).toEqual([8, 6]);
    expect(view.rowAt(3)).toBe('r3');
    expect(view.rowOf('r3')).toBe(3);
    expect(view.rowAt(9)).toBeUndefined();
    expect(view.colOf('nowhere')).toBeNull();
    expect(view.rowReach('r3')).toEqual({ before: 2, through: 3 });
  });

  test('the used area holds every content, own style and merge', () => {
    expect(open().view('s1').usedArea()).toEqual({ top: 1, left: 1, bottom: 8, right: 6 });
  });

  test('an empty document reads as the seed', () => {
    const model = createSheetModel(new Y.Doc(), editable);
    expect(model.sheets()).toEqual([{ id: 's1', name: 'Sheet1', state: 'visible' }]);
    const view = model.view('s1');
    expect([view.rowCount, view.colCount]).toEqual([1000, 26]);
    expect([view.rowAt(1), view.rowAt(1000), view.colAt(26)]).toEqual(['r1', 'r1000', 'c26']);
    expect(view.usedArea()).toBeNull();
  });

  test('a defined name of a sheet that is not in the workbook is not part of it (rule R2)', () => {
    const doc = new Y.Doc();
    const model = createSheetModel(doc, editable);
    const told: string[] = [];
    model.subscribe((changes) => told.push(...changes.map((change) => change.kind)));
    const names = () => [...model.raw.names.keys()].sort();
    model.actions.setCells('s1', [[1, 1, 1]]);
    doc.getMap('names').set('everywhere', '=1');
    doc.getMap('names').set('s1/here', '=2');
    doc.getMap('names').set('s9/later', '=3');
    expect(names()).toEqual(['everywhere', 's1/here']);

    const added = (model.actions.addSheet('Two') as { sheet: string }).sheet;
    doc.getMap('names').set(`${added}/own`, '=4');
    expect(names()).toEqual(['everywhere', 's1/here', `${added}/own`].sort());
    told.length = 0;
    model.actions.deleteSheet(added);
    expect([names(), told.includes('book')]).toEqual([['everywhere', 's1/here'], true]);
    model.undo();
    expect(names()).toEqual(['everywhere', 's1/here', `${added}/own`].sort());
    doc.getMap('names').delete('everywhere');
    expect(names()).toEqual(['s1/here', `${added}/own`].sort());
  });

  test('a sheet that is not in the workbook has no view', () => {
    expect(() => open().view('nowhere')).toThrow();
  });
});
