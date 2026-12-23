import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { Area, SheetStyle } from '../types';
import { done, measure, open, seededDoc } from './helpers';
import { workbookOf } from './workbookOf';

const cell = (row: number, col: number): Area => ({ top: row, left: col, bottom: row, right: col });
const row = (top: number, bottom = top): Area => ({ top, left: 1, bottom, right: 26 });
const column = (left: number, right = left): Area => ({ top: 1, left, bottom: 1000, right });

function setup() {
  const { doc, model } = open({}, seededDoc());
  return { doc, model, view: model.view('s1'), sheet: () => model.raw.sheets.get('s1') };
}

describe('setStyle', () => {
  test('writes one entry of the style table for equal styles, under an id of its content', () => {
    const { model, sheet } = setup();
    model.actions.setStyle('s1', { top: 1, left: 1, bottom: 2, right: 2 }, { bold: true, color: '#112233' });
    expect(model.raw.styles.size).toBe(1);
    const [id] = model.raw.styles.keys();
    expect(id).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect([...(sheet()?.cellStyles.values() ?? [])]).toEqual([id, id, id, id]);
    // Another person, another order of the same choices: the same key.
    const other = setup();
    other.model.actions.setStyle('s1', cell(5, 5), { color: '#112233' });
    other.model.actions.setStyle('s1', cell(5, 5), { bold: true });
    expect(other.model.raw.styles.has(id)).toBe(true);
  });

  test('merges into the present style of each cell, and takes keys away', () => {
    const { model, view } = setup();
    model.actions.setStyle('s1', cell(1, 1), { italic: true, border: { top: { style: 'thin' } } });
    model.actions.setStyle('s1', { top: 1, left: 1, bottom: 1, right: 2 }, { bold: true, border: { left: { style: 'thick', color: '#000000' } } });
    expect(view.styleAt(1, 1)).toEqual({ italic: true, bold: true, border: { top: { style: 'thin' }, left: { style: 'thick', color: '#000000' } } });
    expect(view.styleAt(1, 2)).toEqual({ bold: true, border: { left: { style: 'thick', color: '#000000' } } });
    model.actions.setStyle('s1', cell(1, 1), { italic: false, bold: null, border: { top: null } });
    expect(view.styleAt(1, 1)).toEqual({ border: { left: { style: 'thick', color: '#000000' } } });
    model.actions.setStyle('s1', cell(1, 1), { border: null });
    expect(view.styleAt(1, 1)).toBeUndefined();
  });

  test('whole rows and columns are styled as lines, and cells keep what they showed', () => {
    const { model, view, sheet } = setup();
    model.actions.setStyle('s1', cell(2, 2), { italic: true });
    model.actions.setStyle('s1', column(3), { fill: '#FF0000' });
    expect(sheet()?.colProps.size).toBe(1);
    model.actions.setStyle('s1', row(2), { bold: true });
    expect(sheet()?.rowProps.size).toBe(1);
    expect(view.styleAt(2, 1)).toEqual({ bold: true });
    expect(view.styleAt(2, 2)).toEqual({ italic: true, bold: true });
    // Where the row crosses the styled column, the cell has both.
    expect(view.styleAt(2, 3)).toEqual({ fill: '#FF0000', bold: true });
    expect(sheet()?.cellStyles.size).toBe(2);
    model.actions.setStyle('s1', column(1), { underline: true });
    expect(view.styleAt(2, 1)).toEqual({ bold: true, underline: true });
    expect(view.styleAt(3, 1)).toEqual({ underline: true });
  });

  test('the whole sheet is styled by its columns', () => {
    const { model, view, sheet } = setup();
    model.actions.setStyle('s1', row(2), { italic: true });
    model.actions.setStyle('s1', { top: 1, left: 1, bottom: 1000, right: 26 }, { bold: true });
    expect([sheet()?.colProps.size, sheet()?.rowProps.size, sheet()?.cellStyles.size]).toEqual([26, 1, 0]);
    expect([view.styleAt(1, 1), view.styleAt(2, 9)]).toEqual([{ bold: true }, { italic: true, bold: true }]);
  });

  test('keeps the style table when undone', () => {
    const { model, view } = setup();
    model.actions.setStyle('s1', cell(1, 1), { bold: true });
    model.undo();
    expect([view.styleAt(1, 1), model.raw.styles.size]).toEqual([undefined, 1]);
    model.redo();
    expect(view.styleAt(1, 1)).toEqual({ bold: true });
  });

  test('takes a longer id when the id holds another style', () => {
    const first = setup();
    first.model.actions.setStyle('s1', cell(1, 1), { bold: true });
    const [id] = first.model.raw.styles.keys();
    const second = setup();
    second.doc.getMap('styles').set(id, { italic: true });
    second.model.actions.setStyle('s1', cell(1, 1), { bold: true });
    const used = second.sheet()?.cellStyles.values().next().value as string;
    expect(used).toHaveLength(12);
    expect(used.startsWith(id)).toBe(true);
    expect(second.view.styleAt(1, 1)).toEqual({ bold: true });
    // The same collision met by a third writer gives the same key again.
    second.model.actions.setStyle('s1', cell(2, 2), { bold: true });
    expect(second.model.raw.styles.size).toBe(2);
  });

  test('refuses what the server would refuse, and what passes the limits', () => {
    const { doc, model } = setup();
    const refused = (change: object, area = cell(1, 1)) => model.actions.setStyle('s1', area, change as SheetStyle);
    for (const change of [{ size: 0 }, { size: 410 }, { color: 'red' }, { fill: '#12345' }, { align: 'middle' }, { numFmt: '' }, { font: 'x'.repeat(65) }, { glow: true }, { bold: 'yes' }, { border: { top: { style: 'wavy' } } }]) {
      expect(refused(change)).toEqual({ refused: 'value' });
    }
    expect(refused({ bold: true }, { top: 1, left: 1, bottom: 1001, right: 1 })).toEqual({ refused: 'area' });
    model.actions.insertCols('s1', 1, 300);
    expect(refused({ bold: true }, { top: 1, left: 1, bottom: 999, right: 300 })).toEqual({ refused: 'cellStyles' });
    doc.transact(() => {
      for (let i = 0; i < 4_000; i += 1) doc.getMap('styles').set(`full${i}`, { size: 1 });
    });
    expect(refused({ bold: true })).toEqual({ refused: 'styles' });
    expect(model.raw.sheets.get('s1')?.cellStyles.size).toBe(0);
  });
});

describe('clearFormat', () => {
  test('takes the own styles away, and shows cells of styled lines plain', () => {
    const { model, view, sheet } = setup();
    model.actions.setStyle('s1', cell(1, 1), { bold: true });
    model.actions.setStyle('s1', row(2), { italic: true });
    model.actions.setStyle('s1', column(3), { fill: '#00FF00' });
    model.actions.clearFormat('s1', { top: 1, left: 1, bottom: 3, right: 4 });
    for (const [r, c] of [[1, 1], [2, 1], [2, 3], [3, 3]]) expect(view.styleAt(r, c) ?? {}).toEqual({});
    expect([view.styleAt(2, 5), view.styleAt(4, 3)]).toEqual([{ italic: true }, { fill: '#00FF00' }]);
    expect(sheet()?.cellStyles.has('r1:c1')).toBe(false);
  });

  test('of whole lines takes the line styles away', () => {
    const { model, view, sheet } = setup();
    model.actions.setStyle('s1', row(2), { italic: true });
    model.actions.setStyle('s1', column(3), { fill: '#00FF00' });
    model.actions.resizeRows('s1', 2, 2, 50);
    model.actions.clearFormat('s1', row(2));
    expect([view.rowSize(2), view.styleAt(2, 1), view.styleAt(2, 3) ?? {}]).toEqual([50, undefined, {}]);
    model.actions.clearFormat('s1', { top: 1, left: 1, bottom: 1000, right: 26 });
    expect([sheet()?.colProps.size, sheet()?.cellStyles.size]).toEqual([0, 0]);
  });
});

describe('styling a whole used area', () => {
  test('is split and undone in parts, each within rule W4', async () => {
    const { doc, model } = setup();
    await done(model.actions.setCells('s1', Array.from({ length: 26_000 }, (_, i) => [Math.floor(i / 26) + 1, (i % 26) + 1, i] as [number, number, number])));
    const used = model.view('s1').usedArea() as Area;
    const before = workbookOf(model);
    const found = measure(doc);
    // One row and column short of whole lines, so that every cell takes a style of its own.
    const nearly = { ...used, bottom: used.bottom - 1, right: used.right - 1 };
    await done(model.actions.setStyle('s1', nearly, { bold: true }));
    expect(model.raw.sheets.get('s1')?.cellStyles.size).toBe(999 * 25);
    await done(model.actions.clearFormat('s1', nearly));
    await done(model.undo());
    await done(model.undo());
    expect(workbookOf(model).sheets).toEqual(before.sheets as never);
    expect(found.items).toBeLessThanOrEqual(500);
    expect(found.bytes).toBeLessThanOrEqual(256 * 1024);
    expect(found.list).toBeLessThanOrEqual(2000);
    expect(doc.getMap('styles')).toBeInstanceOf(Y.Map);
  }, 60_000);
});
