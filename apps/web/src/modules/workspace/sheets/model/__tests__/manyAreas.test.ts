// Actions over several areas at once: rows that are deleted and styles that are set or cleared.
import { describe, expect, test } from 'bun:test';
import type { ActionReturn, Area, SheetModel, SheetStyle, SheetView } from '../types';
import { done, importedDoc, measure, open, seededDoc } from './helpers';

const rowsArea = (top: number, bottom = top, right = 26): Area => ({ top, left: 1, bottom, right });
const column = (view: SheetView, col: number, rows: number) => Array.from({ length: rows }, (_, i) => view.cellAt(i + 1, col));

function start() {
  const doc = seededDoc();
  const { model } = open({}, doc);
  return { doc, model, actions: model.actions, view: model.view('s1') };
}

async function numbered(rows: number) {
  const all = start();
  await done(all.actions.setCells('s1', Array.from({ length: rows }, (_, i) => [i + 1, 1, i + 1] as const)));
  return all;
}

/** Every second row of the sheet `big` of 6,000 rows. */
const everyOther = () => Array.from({ length: 3_000 }, (_, i) => rowsArea(2 * i + 1, 2 * i + 1, 2));

/** How many transactions an action on such a sheet takes. */
async function transactionsOf(act: (actions: SheetModel['actions']) => ActionReturn): Promise<number> {
  const doc = importedDoc(6_000);
  const { model } = open({}, doc);
  const found = measure(doc);
  await done(act(model.actions));
  return found.updates;
}

describe('deleteRowAreas', () => {
  test('deletes the rows of every area, overlapping ones once, in one step', async () => {
    const { model, actions, view } = await numbered(10);
    await done(actions.deleteRowAreas('s1', [{ top: 2, left: 3, bottom: 3, right: 4 }, rowsArea(3, 4), rowsArea(8), rowsArea(8)]));
    expect(view.rowCount).toBe(996);
    expect(column(view, 1, 6)).toEqual([1, 5, 6, 7, 9, 10]);
    await done(model.undo());
    expect(view.rowCount).toBe(1_000);
    expect(column(view, 1, 10)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  test('thousands of separate rows are one step in as few transactions as one area of as many rows', async () => {
    const doc = importedDoc(6_000);
    const { model } = open({}, doc);
    const view = model.view('big');
    const together = await transactionsOf((actions) => actions.deleteRows('big', 1, 3_000));
    const found = measure(doc);
    await done(model.actions.deleteRowAreas('big', everyOther()));
    expect(view.rowCount).toBe(3_000);
    expect(view.rowAt(1)).toBe('q2');
    expect(found.updates).toBe(together);
    expect(found.items).toBeLessThanOrEqual(500);
    await done(model.undo());
    expect(view.rowCount).toBe(6_000);
    expect(model.canUndo).toBe(false);
  });

  test('a merge that reaches out of the areas reads as after deleteRows', async () => {
    const one = start();
    const several = start();
    for (const { actions } of [one, several]) {
      await done(actions.merge('s1', { top: 2, left: 1, bottom: 6, right: 2 }));
      await done(actions.merge('s1', { top: 8, left: 1, bottom: 12, right: 2 }));
    }
    await done(one.actions.deleteRows('s1', 10, 13));
    await done(one.actions.deleteRows('s1', 1, 3));
    await done(several.actions.deleteRowAreas('s1', [rowsArea(1, 3), rowsArea(10, 13)]));
    expect(several.view.merges).toEqual(one.view.merges);
    expect(several.view.rowCount).toBe(one.view.rowCount);
  });

  test('refuses before anything is written when one area is not of the sheet', async () => {
    const { doc, actions } = start();
    const found = measure(doc);
    expect(actions.deleteRowAreas('s1', [rowsArea(1), rowsArea(1_001)])).toEqual({ refused: 'area' });
    expect(actions.deleteRowAreas('nope', [rowsArea(1)])).toEqual({ refused: 'sheet' });
    expect(actions.setStyle('s1', [rowsArea(1), rowsArea(1_001)], { bold: true })).toEqual({ refused: 'area' });
    expect(actions.clearFormat('s1', [rowsArea(1), { top: 1, left: 1, bottom: 1, right: 27 }])).toEqual({ refused: 'area' });
    expect(await actions.deleteRowAreas('s1', [])).toEqual({ done: true });
    expect(await actions.setStyle('s1', [], { bold: true })).toEqual({ done: true });
    expect(found.updates).toBe(0);
  });
});

/** The styles the first rows and columns show. */
const shown = (view: SheetView): (SheetStyle | null)[] =>
  Array.from({ length: 12 * 26 }, (_, i) => view.styleAt(1 + Math.floor(i / 26), 1 + (i % 26)) ?? null);

const AREAS: Area[][] = [
  [{ top: 2, left: 2, bottom: 3, right: 3 }, { top: 3, left: 3, bottom: 5, right: 5 }],
  [rowsArea(2), rowsArea(5, 6), { top: 1, left: 4, bottom: 1_000, right: 4 }],
  [rowsArea(4), { top: 3, left: 2, bottom: 7, right: 3 }, { top: 1, left: 6, bottom: 1_000, right: 7 }],
  [{ top: 1, left: 1, bottom: 1_000, right: 26 }, rowsArea(3)],
  [{ top: 9, left: 1, bottom: 10, right: 4 }, { top: 2, left: 1, bottom: 2, right: 4 }, rowsArea(10, 11)],
];

/** Styles of cells, rows and columns that cross the areas. */
async function styled() {
  const all = start();
  await done(all.actions.setStyle('s1', { top: 1, left: 3, bottom: 1_000, right: 3 }, { italic: true }));
  await done(all.actions.setStyle('s1', rowsArea(3), { fill: '#112233' }));
  await done(all.actions.setStyle('s1', rowsArea(10), { underline: true }));
  await done(all.actions.setStyle('s1', { top: 2, left: 2, bottom: 2, right: 6 }, { strike: true }));
  return all;
}

describe('styles over several areas', () => {
  test.each(AREAS)('setStyle shows what setting each area in turn shows (%#)', async (...areas) => {
    const inTurn = await styled();
    const atOnce = await styled();
    for (const area of areas) await done(inTurn.actions.setStyle('s1', area, { bold: true }));
    await done(atOnce.actions.setStyle('s1', areas, { bold: true }));
    expect(shown(atOnce.view)).toEqual(shown(inTurn.view));
  });

  test.each(AREAS)('clearFormat shows what clearing each area in turn shows (%#)', async (...areas) => {
    const inTurn = await styled();
    const atOnce = await styled();
    for (const area of areas) await done(inTurn.actions.clearFormat('s1', area));
    await done(atOnce.actions.clearFormat('s1', areas));
    expect(shown(atOnce.view)).toEqual(shown(inTurn.view));
  });

  test('is one step to undo', async () => {
    const { model, actions, view } = await styled();
    const before = shown(view);
    await done(actions.setStyle('s1', AREAS[2], { bold: true }));
    await done(model.undo());
    expect(shown(view)).toEqual(before);
  });

  test('thousands of separate rows are one step in as few transactions as one area of as many rows', async () => {
    const doc = importedDoc(6_000);
    const { model } = open({}, doc);
    const view = model.view('big');
    const together = await transactionsOf((actions) => actions.setStyle('big', rowsArea(1, 3_000, 2), { bold: true }));
    const found = measure(doc);
    await done(model.actions.setStyle('big', everyOther(), { bold: true }));
    expect(view.styleAt(5_999, 2)).toEqual({ bold: true });
    expect(view.styleAt(6_000, 2)).toBeUndefined();
    expect(found.updates).toBe(together);
    expect(found.items).toBeLessThanOrEqual(500);
    await done(model.undo());
    expect(view.styleAt(1, 1)).toBeUndefined();
  });

  test('cells that two areas share count once against the limit', async () => {
    const { actions, view } = start();
    const areas = Array.from({ length: 12 }, (_, i) => ({ top: 1, left: 1 + (i % 2), bottom: 999, right: 25 }));
    await done(actions.setStyle('s1', areas, { bold: true }));
    expect(view.styleAt(999, 25)).toEqual({ bold: true });
  });

  test('areas of too many cells together are refused at once', () => {
    const { model } = open({}, importedDoc(200_000));
    const half = (left: number): Area => ({ top: 2, left, bottom: 150_000, right: left });
    expect(model.actions.setStyle('big', [half(1), half(2)], { bold: true })).toEqual({ refused: 'cellStyles' });
  });
});
