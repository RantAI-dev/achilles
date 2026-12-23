import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import cases from '@/lib/__tests__/fixtures/sheet-doc-cases.json';
import { moveReferences, positionsOf, shiftFormula } from '../shiftTokens';
import { scanFormula } from '../tokens';
import type { Area, CellPosition, SheetModel } from '../types';
import { done, importedDoc, open, seededDoc } from './helpers';
import { workbookOf } from './workbookOf';

/** A stored formula: each reference is written between braces here, between backticks in the cell. */
const f = (text: string) => text.replaceAll('{', '`').replaceAll('}', '`');

interface Ref {
  sheet: number;
  formula: string;
  resolved: Area;
}
interface Case {
  name: string;
  base: string | null;
  updates: string[];
  refs: Ref[];
}

describe('references resolve as in the committed cases (rule R5)', () => {
  const bytes = (base64: string) => Uint8Array.from(Buffer.from(base64, 'base64'));
  for (const one of (cases as unknown as { cases: Case[] }).cases.filter((c) => c.refs.length > 0)) {
    test(one.name, () => {
      const { doc, model } = open();
      if (one.base) Y.applyUpdate(doc, bytes(one.base));
      for (const update of one.updates) Y.applyUpdate(doc, bytes(update));
      for (const ref of one.refs) {
        const scanned = scanFormula(ref.formula);
        if (!('tokens' in scanned)) throw new Error('not a formula');
        const found = positionsOf(model.view(model.raw.order[ref.sheet]), scanned.tokens[0].reference);
        expect(found && { rows: [...(found.rows ?? [])].sort((a, b) => a - b), cols: [...(found.cols ?? [])].sort((a, b) => a - b) }).toEqual({
          rows: [ref.resolved.top, ref.resolved.bottom],
          cols: [ref.resolved.left, ref.resolved.right],
        });
      }
    });
  }
});

const at = (row: number, col: number, sheet = 's1'): CellPosition => ({ sheet, row, col });

/** The seed, and a second sheet `other` whose rows and columns have their own ids. */
function grids() {
  const { model } = open({}, seededDoc());
  const other = (model.actions.addSheet('Other') as { sheet: string }).sheet;
  const view = model.view(other);
  const o = (row: number, col: number) => `${view.rowAt(row)},${view.colAt(col)}`;
  return { model, other, o };
}

describe('shiftFormula', () => {
  const shift = (model: SheetModel, text: string, from: CellPosition, to: CellPosition) => shiftFormula(f(text), from, to, model);

  test('moves every part without $ by the distance between the cells', () => {
    const { model } = grids();
    expect(shift(model, '={r1,c1}+{$r1,c1}+{r1,$c1}+{$r1,$c1}', at(1, 2), at(3, 5))).toBe(f('={r3,c4}+{$r1,c4}+{r3,$c1}+{$r1,$c1}'));
    expect(shift(model, '=SUM({r1,c1:r5,$c2})', at(6, 1), at(7, 2))).toBe(f('=SUM({r2,c2:r6,$c2})'));
  });

  test('moves whole rows and columns alike', () => {
    const { model } = grids();
    expect(shift(model, '=SUM({,c1:,$c2})+SUM({r1,:$r2,})', at(1, 1), at(3, 2))).toBe(f('=SUM({,c2:,$c2})+SUM({r3,:$r2,})'));
  });

  test('gives #REF! past the start and #n past the end', () => {
    const { model } = grids();
    expect(shift(model, '=1+{r1,c1}', at(2, 2), at(1, 1))).toBe('=1+#REF!');
    expect(shift(model, '=SUM({r1,c1:r3,c1})', at(5, 1), at(4, 1))).toBe('=SUM(#REF!)');
    expect(shift(model, '={r999,c26}', at(1, 1), at(3, 3))).toBe(f('={#1001,#28}'));
    expect(shift(model, '={#1001,#28}', at(3, 3), at(1, 1))).toBe(f('={r999,c26}'));
  });

  test('gives #REF! past the last row or column a reference can name', () => {
    const { model } = grids();
    expect(shift(model, '={#1048576,c1}', at(1, 1), at(2, 1))).toBe('=#REF!');
    expect(shift(model, '={r1,#16384}', at(1, 1), at(1, 2))).toBe('=#REF!');
    expect(shift(model, '={#1048575,c1}', at(1, 1), at(2, 1))).toBe(f('={#1048576,c1}'));
  });

  test('leaves strings, #REF! and references that read as #REF! as they are', () => {
    const { model } = grids();
    model.actions.deleteRows('s1', 5, 5);
    const text = '="{r1,c1}"&#REF!&{r5,c1}&{nowhere!r1,c1}&{gone,c1}';
    expect(shift(model, text, at(1, 1), at(2, 2))).toBe(f(text));
  });

  test('counts live positions, and shrinks a range as it reads', () => {
    const { model } = grids();
    model.actions.deleteRows('s1', 3, 3);
    // Row 2 and the row two below it have the deleted row between them in the list.
    expect(shift(model, '={r2,c1}', at(1, 1), at(2, 1))).toBe(f('={r4,c1}'));
    expect(shift(model, '=SUM({r3,c1:r5,c1})', at(1, 1), at(2, 1))).toBe(f('=SUM({r5,c1:r6,c1})'));
    expect(shift(model, '=SUM({r5,c1:r3,c1})', at(1, 1), at(2, 1))).toBe(f('=SUM({r6,c1:r5,c1})'));
    // An axis that does not move keeps what is written.
    expect(shift(model, '=SUM({r3,c1:r5,c1})', at(1, 1), at(1, 2))).toBe(f('=SUM({r3,c2:r5,c2})'));
  });

  test('keeps a token without a sheet without one, in the ids of the target sheet', () => {
    const { model, other, o } = grids();
    expect(shift(model, '={r1,c1}+{$r2,$c2}', at(1, 1), at(2, 1, other))).toBe(f(`={${o(2, 1)}}+{$${o(2, 2).replace(',', ',$')}}`));
    expect(shift(model, `={s1!r1,c1}+{${other}!${o(1, 1)}}`, at(1, 1), at(2, 1, other))).toBe(
      f(`={s1!r2,c1}+{${other}!${o(2, 1)}}`),
    );
  });
});

describe('moveReferences', () => {
  const area = (top: number, left: number, bottom: number, right: number) => ({ sheet: 's1', area: { top, left, bottom, right } });

  test('points references wholly in the moved area at its new place, and keeps $ signs', () => {
    const { model } = grids();
    const move = (text: string) => moveReferences(f(text), at(20, 20), area(1, 1, 3, 3), at(11, 5), model);
    expect(move('={r1,c1}+{$r2,$c2}+SUM({r1,c1:r3,c3})')).toBe(f('={r11,c5}+{$r12,$c6}+SUM({r11,c5:r13,c7})'));
    // Partly outside, or whole lines: they stay.
    expect(move('=SUM({r1,c1:r4,c1})+SUM({,c1:,c1})+{r4,c1}')).toBe(f('=SUM({r1,c1:r4,c1})+SUM({,c1:,c1})+{r4,c1}'));
  });

  test('moves whole columns when all of them are moved', () => {
    const { model } = grids();
    expect(moveReferences(f('=SUM({,c2:,$c3})'), at(1, 1), area(1, 2, 1000, 3), at(1, 10), model)).toBe(f('=SUM({,c10:,$c11})'));
  });

  test('names the sheets a move to another sheet needs', () => {
    const { model, other, o } = grids();
    const move = (text: string, own: CellPosition) => moveReferences(f(text), own, area(1, 1, 2, 2), at(1, 1, other), model);
    // A formula that stays behind follows the moved cell to the other sheet.
    expect(move('={r1,c1}+{s1!r2,c2}+{r5,c5}', at(20, 1))).toBe(f(`={${other}!${o(1, 1)}}+{${other}!${o(2, 2)}}+{r5,c5}`));
    // A formula that moves keeps pointing at what stayed.
    expect(move('={r1,c1}+{r5,c5}', at(1, 2))).toBe(f(`={${o(1, 1)}}+{s1!r5,c5}`));
  });
});

describe('moveCells', () => {
  function setup() {
    const found = grids();
    const { model, other, o } = found;
    model.actions.setCells('s1', [
      [1, 1, 10],
      [2, 1, f('={r1,c1}*2')],
      [2, 2, f('={r9,c9}')],
      [9, 1, f('=SUM({r1,c1:r2,c1})')],
    ]);
    model.actions.setCells(other, [[1, 1, f('={s1!r2,c1}')]]);
    model.actions.setStyle('s1', { top: 1, left: 1, bottom: 1, right: 1 }, { bold: true });
    return { ...found, view: model.view('s1'), otherView: model.view(other), o };
  }

  test('moves contents and styles and rewrites what refers to them, in one step', () => {
    const { model, view, otherView } = setup();
    const before = workbookOf(model);
    expect(model.actions.moveCells('s1', { top: 1, left: 1, bottom: 2, right: 2 }, 's1', 4, 4)).toEqual({ done: true });
    expect([view.cellAt(1, 1), view.styleAt(1, 1), view.cellAt(2, 1)]).toEqual([undefined, undefined, undefined]);
    expect([view.cellAt(4, 4), view.styleAt(4, 4)]).toEqual([10, { bold: true }]);
    expect([view.cellAt(5, 4), view.cellAt(5, 5)]).toEqual([f('={r4,c4}*2'), f('={r9,c9}')]);
    expect(view.cellAt(9, 1)).toBe(f('=SUM({r4,c4:r5,c4})'));
    expect(otherView.cellAt(1, 1)).toBe(f('={s1!r5,c4}'));
    model.undo();
    expect(workbookOf(model).sheets).toEqual(before.sheets as never);
  });

  test('to another sheet, with names', () => {
    const { model, view, other, otherView, o } = setup();
    model.actions.moveCells('s1', { top: 1, left: 1, bottom: 2, right: 2 }, other, 1, 3);
    expect([view.cellAt(1, 1), otherView.cellAt(1, 3), otherView.styleAt(1, 3)]).toEqual([undefined, 10, { bold: true }]);
    expect(otherView.cellAt(2, 3)).toBe(f(`={${o(1, 3)}}*2`));
    expect(otherView.cellAt(2, 4)).toBe(f('={s1!r9,c9}'));
    expect(view.cellAt(9, 1)).toBe(f(`=SUM({${other}!${o(1, 3)}:${o(2, 3)}})`));
    expect(otherView.cellAt(1, 1)).toBe(f(`={${other}!${o(2, 3)}}`));
  });

  test('works when the two areas overlap', () => {
    const { model } = open({}, seededDoc());
    const view = model.view('s1');
    model.actions.setCells('s1', [[1, 1, 1], [2, 1, 2], [3, 1, 3], [4, 1, 'gone']]);
    model.actions.moveCells('s1', { top: 1, left: 1, bottom: 3, right: 1 }, 's1', 2, 1);
    expect([1, 2, 3, 4].map((row) => view.cellAt(row, 1))).toEqual([undefined, 1, 2, 3]);
    model.actions.moveCells('s1', { top: 2, left: 1, bottom: 4, right: 1 }, 's1', 1, 1);
    expect([1, 2, 3, 4].map((row) => view.cellAt(row, 1))).toEqual([1, 2, 3, undefined]);
  });

  test('takes the styles of lines along as styles of the cells', () => {
    const { model } = open({}, seededDoc());
    const view = model.view('s1');
    model.actions.setStyle('s1', { top: 1, left: 1, bottom: 1, right: 26 }, { italic: true });
    model.actions.setStyle('s1', { top: 1, left: 4, bottom: 1000, right: 4 }, { bold: true });
    model.actions.setCells('s1', [[1, 1, 'x'], [5, 4, 'y']]);
    model.actions.moveCells('s1', { top: 1, left: 1, bottom: 1, right: 2 }, 's1', 5, 4);
    expect([view.cellAt(5, 4), view.styleAt(5, 4), view.styleAt(5, 5)]).toEqual(['x', { italic: true }, { italic: true }]);
    // The source keeps the style of its row.
    expect([view.cellAt(1, 1), view.styleAt(1, 1)]).toEqual([undefined, { italic: true }]);
  });

  test('rewrites names, and the far corner of an array formula that moves', () => {
    const { doc, model } = open({}, seededDoc());
    const view = model.view('s1');
    doc.getMap('names').set('total', f('={s1!r1,c1}'));
    doc.getMap('names').set('s1/mine', f('={r1,c2}'));
    model.actions.setCells('s1', [[1, 1, { f: f('={r5,c5}'), to: 'r2:c2' }]]);
    model.actions.moveCells('s1', { top: 1, left: 1, bottom: 2, right: 2 }, 's1', 3, 3);
    expect(view.cellAt(3, 3)).toEqual({ f: f('={r5,c5}'), to: 'r4:c4' });
    expect([model.raw.names.get('total'), model.raw.names.get('s1/mine')]).toEqual([f('={s1!r3,c3}'), f('={r3,c4}')]);
  });

  test('takes merges along that lie in the area, and removes those it covers', () => {
    const { model } = open({}, seededDoc());
    const view = model.view('s1');
    model.actions.merge('s1', { top: 1, left: 1, bottom: 1, right: 2 });
    model.actions.merge('s1', { top: 6, left: 5, bottom: 6, right: 6 });
    model.actions.moveCells('s1', { top: 1, left: 1, bottom: 2, right: 2 }, 's1', 6, 5);
    expect(view.merges).toEqual([{ top: 6, left: 5, bottom: 6, right: 6 }]);
    model.undo();
    expect(view.merges).toEqual([
      { top: 1, left: 1, bottom: 1, right: 2 },
      { top: 6, left: 5, bottom: 6, right: 6 },
    ]);
  });

  test('refuses a move that needs more cell styles than the workbook may hold', async () => {
    const { doc, model } = open({}, importedDoc(140_000));
    await done(model.actions.insertCols('big', 3, 2));
    await done(model.actions.setStyle('big', { top: 1, left: 1, bottom: 140_000, right: 2 }, { bold: true }));
    const before = Y.encodeStateVector(doc);
    // The styles of the columns would become styles of 280,000 cells.
    expect(await model.actions.moveCells('big', { top: 1, left: 1, bottom: 140_000, right: 2 }, 'big', 1, 3)).toEqual({ refused: 'cellStyles' });
    expect(Y.encodeStateVector(doc)).toEqual(before);
  }, 60_000);

  test('refuses to cut through a merge or an array formula, and changes nothing', () => {
    const { doc, model } = open({}, seededDoc());
    model.actions.merge('s1', { top: 2, left: 2, bottom: 3, right: 3 });
    model.actions.setCells('s1', [[10, 1, { f: '=1', to: 'r11:c1' }], [1, 1, 'x']]);
    const before = Y.encodeStateVector(doc);
    const move = (top: number, left: number, bottom: number, right: number, row: number, col: number) =>
      model.actions.moveCells('s1', { top, left, bottom, right }, 's1', row, col);
    expect(move(1, 1, 2, 2, 20, 20)).toEqual({ refused: 'mergeCut' });
    expect(move(1, 1, 1, 1, 3, 3)).toEqual({ refused: 'mergeCut' });
    expect(move(11, 1, 11, 1, 20, 1)).toEqual({ refused: 'arrayFormula' });
    expect(move(1, 1, 1, 1, 11, 1)).toEqual({ refused: 'arrayFormula' });
    expect(move(1, 1, 2, 2, 1000, 26)).toEqual({ refused: 'area' });
    expect(Y.encodeStateVector(doc)).toEqual(before);
  });
});
