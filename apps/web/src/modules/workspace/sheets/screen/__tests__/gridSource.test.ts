import { describe, expect, it, spyOn } from 'bun:test';
import * as Y from 'yjs';
import { TestDocument } from '../../calc/__tests__/support/engine';
import { DEFAULT_COL_WIDTH, DEFAULT_ROW_HEIGHT } from '../gridSource';
import { Workbook } from '../workbook';
import { FakeCalc } from './support/fakeCalc';

function open() {
  const doc = new Y.Doc();
  const calc = new FakeCalc();
  const workbook = new Workbook(doc, calc, { editable: () => true });
  const { actions } = workbook.model;
  const view = workbook.model.view('s1');
  const key = (row: number, col: number) => `${view.rowAt(row)}:${view.colAt(col)}`;
  return { doc, calc, workbook, actions, view, key, source: workbook.source('s1') };
}

describe('grid source', () => {
  it('has the counts of the sheet, default sizes, 0 for hidden lines and the frozen parts', () => {
    const { actions, source } = open();
    expect([source.rowCount, source.colCount]).toEqual([1000, 26]);
    expect([source.rowSize(1), source.colSize(1)]).toEqual([DEFAULT_ROW_HEIGHT, DEFAULT_COL_WIDTH]);

    actions.resizeRows('s1', 2, 2, 40);
    actions.resizeCols('s1', 2, 2, 180);
    actions.hideRows('s1', 3, 3);
    actions.hideCols('s1', 3, 3);
    actions.freeze('s1', 1, 2);

    expect([source.rowSize(2), source.colSize(2)]).toEqual([40, 180]);
    expect([source.rowSize(3), source.colSize(3)]).toEqual([0, 0]);
    expect([source.frozenRows, source.frozenCols]).toEqual([1, 2]);
  });

  it('shows the stored value until there is a calculated one', () => {
    const { actions, calc, source, key } = open();
    actions.setCells('s1', [
      [1, 1, 12.5],
      [1, 2, "'=not a formula"],
      [1, 3, true],
      [1, 4, '=`r1,c1`'],
    ]);

    expect(source.cell(1, 1)).toMatchObject({ text: '12.5', kind: 'number' });
    expect(source.cell(1, 2)).toMatchObject({ text: '=not a formula', kind: 'text' });
    expect(source.cell(1, 3)).toMatchObject({ text: 'TRUE', kind: 'bool' });
    expect(source.cell(1, 4)).toMatchObject({ text: '', pending: true });
    expect(source.cell(2, 1)).toBeNull();

    calc.values.set(`s1/${key(1, 1)}`, { value: 12.5, text: '$12.50' });
    calc.values.set(`s1/${key(1, 4)}`, { value: { error: '#REF!' }, text: '#REF!' });
    expect(source.cell(1, 1)).toMatchObject({ text: '$12.50', kind: 'number' });
    expect(source.cell(1, 4)).toMatchObject({ text: '#REF!', kind: 'error' });
    expect(source.cell(1, 4)?.pending).toBeUndefined();
  });

  it('marks stale values as pending and carries the style, also on an empty cell', () => {
    const { actions, calc, source, key } = open();
    actions.setCells('s1', [[1, 1, 1]]);
    actions.setStyle('s1', { top: 1, left: 1, bottom: 1, right: 2 }, { bold: true });
    calc.values.set(`s1/${key(1, 1)}`, { value: 1, text: '1' });
    calc.stale.add(`s1/${key(1, 1)}`);

    expect(source.cell(1, 1)).toMatchObject({ text: '1', pending: true, style: { bold: true } });
    expect(source.cell(1, 2)).toMatchObject({ text: '', style: { bold: true } });
  });

  it('gives the merges and the last used cell', () => {
    const { actions, source } = open();
    actions.setCells('s1', [[5, 3, 'x']]);
    actions.merge('s1', { top: 1, left: 1, bottom: 2, right: 2 });

    expect(source.merges).toEqual([{ top: 1, left: 1, bottom: 2, right: 2 }]);
    expect(source.lastUsed?.()).toEqual({ row: 5, col: 3 });
  });

  it('tells the grid whether contents or the layout changed', () => {
    const { actions, calc, source, key } = open();
    const seen: string[] = [];
    source.subscribe((change) => seen.push(change));
    const told = () => seen.splice(0);

    actions.setCells('s1', [[1, 1, 'a']]);
    expect([...new Set(told())]).toEqual(['cells']);
    actions.resizeRows('s1', 1, 1, 30);
    expect(told()).toContain('layout');
    actions.insertCols('s1', 1, 1);
    expect(told()).toContain('layout');
    calc.post('s1', [key(1, 1)]);
    expect(told()).toEqual(['cells']);
    calc.post('other', ['r1:c1']);
    expect(told()).toEqual([]);
  });
});

describe('a formula while nothing can calculate or write it', () => {
  function unwritten() {
    const doc = new Y.Doc();
    const calc = new FakeCalc();
    calc.getSnapshot = () => ({ status: 'failed', version: 1 });
    const workbook = new Workbook(doc, calc, { editable: () => true }, () => null);
    const { model } = workbook;
    const source = workbook.source('s1');
    const view = model.view('s1');
    model.actions.setCells('s1', [[1, 1, 5]]);
    model.actions.setCells('s1', [[1, 2, `=SUM(\`${view.rowAt(1)},${view.colAt(1)}\`)`]]);
    return { doc, model, source };
  }

  it('is read from the lines of the sheet, which another value does not have read again', () => {
    const { doc, model, source } = unwritten();
    expect(source.cell(1, 2)?.text).toBe('=SUM(A1)');
    const reads = spyOn(doc.getMap<Y.Map<unknown>>('sheets').get('s1')!, 'get');
    model.actions.setCells('s1', [[1, 1, 6]]);
    reads.mockClear();
    expect(source.cell(1, 2)?.text).toBe('=SUM(A1)');
    expect(reads.mock.calls.filter(([key]) => key === 'cells')).toEqual([]);
    reads.mockRestore();
    model.actions.insertRows('s1', 1, 1);
    expect(source.cell(2, 2)?.text).toBe('=SUM(A2)');
  });

  it('shows no id when its references cannot be told', () => {
    const { doc, model, source } = unwritten();
    const batches = doc.getMap<Y.Map<unknown>>('sheets').get('s1')!.get('cells') as Y.Array<Y.Array<unknown>>;
    const last = JSON.stringify(batches.get(batches.length - 1).toArray());
    batches.push([Y.Array.from(JSON.parse(last.replace('SUM(`', 'SUM(`no reference ')) as unknown[])]);
    expect(model.view('s1').cellAt(1, 2)).toContain('`no reference');
    expect(source.cell(1, 2)?.text).toBe('#REF!');
  });
});

describe('changes to the calculation', () => {
  /** What the calculation knows, built from the first state and every change since. */
  function followed() {
    const opened = open();
    const known = new TestDocument();
    const first = opened.workbook.state();
    known.load(first.book, first.sheets);
    const follow = () => known.apply(opened.calc.changes.splice(0));
    /** The sheets of the workbook only: what left it may stay in the calculation. */
    const matches = () => {
      const now = opened.workbook.state();
      const held = known.snapshot();
      expect(held.book).toEqual(now.book);
      const bySheet = new Map(held.sheets);
      for (const [id, sheet] of now.sheets) {
        const have = bySheet.get(id);
        expect(have && { ...have, cells: new Map(have.cells), cellStyles: new Map(have.cellStyles) }).toEqual({
          ...sheet,
          cells: new Map(sheet.cells),
          cellStyles: new Map(sheet.cellStyles),
        });
      }
    };
    return { ...opened, follow, matches };
  }

  it('keeps the calculation equal to the document through cells, styles and structure', () => {
    const { actions, follow, matches } = followed();
    actions.setCells('s1', [[1, 1, 1], [2, 2, 'two']]);
    actions.setStyle('s1', { top: 1, left: 1, bottom: 1, right: 1 }, { italic: true });
    actions.insertRows('s1', 1, 2);
    actions.deleteCols('s1', 3, 3);
    actions.renameSheet('s1', 'Budget');
    actions.setCells('s1', [[3, 1, null]]);
    follow();
    matches();
  });

  it('sends the cells of a sheet that joins', () => {
    const { actions, follow, matches } = followed();
    actions.setCells('s1', [[1, 1, 1]]);
    const made = actions.duplicateSheet('s1', 'Copy');
    expect(made).toMatchObject({ done: true });
    follow();
    matches();
  });

  it('calculates everything again when a sheet comes back', () => {
    const { actions, calc, workbook } = followed();
    const made = actions.addSheet('Second') as { sheet: string };
    actions.deleteSheet(made.sheet);
    const before = calc.loads;
    workbook.model.undo();
    expect(calc.loads).toBe(before + 1);
  });

  it('calculates everything again when another writes the first content of an empty sheet', () => {
    const { doc, calc } = open();
    const other = new Y.Doc();
    const writer = new Workbook(other, new FakeCalc(), { editable: () => true });
    writer.model.actions.setCells('s1', [[1, 1, 'theirs']]);
    const before = calc.loads;
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other), 'server');
    expect(calc.loads).toBe(before + 1);
  });
});
