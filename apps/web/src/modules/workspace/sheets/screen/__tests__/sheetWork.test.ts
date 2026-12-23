import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { SHEET_SEED } from '../../model/seed';
import { createSheetModel } from '../../model/sheetModel';
import { writeToken } from '../../model/tokens';
import type { SheetModel } from '../../model/types';
import { readSheetWork, sheetWorkReader } from '../sheetWork';

/** The updates that `write` makes on a seeded document. */
function work(write: (model: SheetModel, sheet: string) => void, before?: (model: SheetModel, sheet: string) => void) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, SHEET_SEED);
  const model = createSheetModel(doc, { editable: () => true });
  const sheet = model.raw.order[0];
  before?.(model, sheet);
  const updates: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array) => updates.push(update));
  write(model, sheet);
  return { doc, model, sheet, updates };
}

const lines = (doc: Y.Doc, updates: Uint8Array[]) =>
  readSheetWork(doc, updates).map((block) => {
    expect(block.type).toBe('paragraph');
    return (block.content ?? []).map((part) => (part as { text?: string }).text).join('');
  });

const cellToken = (model: SheetModel, sheet: string, row: number, col: number, other: string | null = null) => {
  const view = model.view(sheet);
  return writeToken(other, { shape: 'cell', first: { row: { absolute: false, at: view.rowAt(row)! }, col: { absolute: col === 2, at: view.colAt(col)! } } });
};

describe('readSheetWork', () => {
  test('gives a paragraph per written cell with its address', () => {
    const { doc, updates } = work((model, sheet) => {
      model.actions.setCells(sheet, [
        [7, 2, 'hello'],
        [1, 1, 12.5],
        [2, 1, true],
        [3, 1, "'=not a formula"],
      ]);
    });
    expect(lines(doc, updates)).toEqual(['Sheet1!A1: 12.5', 'Sheet1!A2: TRUE', 'Sheet1!A3: =not a formula', 'Sheet1!B7: hello']);
  });

  test('writes formulas with addresses, also of another sheet', () => {
    const { doc, updates } = work(
      (model, sheet) => {
        const other = model.raw.order[1];
        model.actions.setCells(sheet, [[5, 1, `=${cellToken(model, sheet, 2, 2)}+${cellToken(model, other, 3, 1, other)}&"\`x\`"`]]);
      },
      (model) => void model.actions.addSheet('My data'),
    );
    expect(lines(doc, updates)).toEqual(['Sheet1!A5: =$B2+\'My data\'!A3&"`x`"']);
  });

  test('names a sheet as the screen shows it, for the cell and for what it refers to', () => {
    const { doc, updates } = work(
      (model, sheet) => {
        const other = model.raw.order[1];
        model.actions.setCells(other, [[5, 1, `=${cellToken(model, sheet, 2, 1, sheet)}`]]);
      },
      (model) => void model.actions.addSheet('Other'),
    );
    const [first, second] = [...doc.getMap('sheets').keys()];
    const shown = new Map([[first, 'Sheet1 (3)'], [second, 'Other (2)']]);
    const read = sheetWorkReader(() => shown);
    expect(read(doc, updates).map((block) => (block.content?.[0] as { text?: string }).text)).toEqual(["Other (2)!A5: ='Sheet1 (3)'!A2"]);
    expect(lines(doc, updates)).toEqual(['Other!A5: =Sheet1!A2']);
  });

  test('says where a reference is gone', () => {
    const { doc, model, sheet, updates } = work((model, sheet) => void model.actions.setCells(sheet, [[5, 1, `=${cellToken(model, sheet, 2, 1)}`]]));
    model.actions.deleteRows(sheet, 2, 2);
    expect(lines(doc, updates)).toEqual(['Sheet1!A4: =#REF!']);
  });

  test('makes a new list each time and adds no root', () => {
    const { doc, updates } = work((model, sheet) => void model.actions.setCells(sheet, [[1, 1, 'a']]));
    expect(readSheetWork(doc, updates)).not.toBe(readSheetWork(doc, updates));
    expect(doc.share.has('default')).toBe(false);
    const empty = new Y.Doc();
    expect(readSheetWork(empty, updates)).toEqual([]);
    expect([...empty.share.keys()]).toEqual([]);
  });

  test('does not throw for a damaged document', () => {
    const { doc, sheet, updates } = work((model, held) => void model.actions.setCells(held, [[1, 1, 'a']]));
    doc.getMap<Y.Map<unknown>>('sheets').get(sheet)!.set('cells', 'nonsense');
    expect(() => readSheetWork(doc, updates)).not.toThrow();
    expect(() => readSheetWork(doc, [new Uint8Array([9, 9, 9])])).not.toThrow();
    expect(lines(doc, [new Uint8Array([9, 9, 9])])).toEqual(['Some changes could not be read']);
  });
});
