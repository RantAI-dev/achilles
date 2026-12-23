import { describe, expect, test } from 'bun:test';
import type * as Y from 'yjs';
import type { RawChange } from '../types';
import { open, seededDoc } from './helpers';

const area = (top: number, left: number, bottom: number, right: number) => ({ top, left, bottom, right });

/** The stored merges of the seed sheet, standing or not. */
const stored = (doc: Y.Doc) => doc.getMap<Y.Map<unknown>>('sheets').get('s1')?.get('merges') as Y.Map<string>;

describe('merge and unmerge', () => {
  test('a cell under a merge is not part of the grid until it is unmerged', () => {
    const { model } = open({}, seededDoc());
    const view = model.view('s1');
    model.actions.setCells('s1', [
      [1, 1, 'first'],
      [2, 2, 'under'],
    ]);
    expect(model.actions.merge('s1', area(1, 1, 2, 2))).toEqual({ done: true });
    expect([view.merges, view.cellAt(1, 1), view.cellAt(2, 2)]).toEqual([[area(1, 1, 2, 2)], 'first', undefined]);
    model.actions.unmerge('s1', area(2, 2, 2, 2));
    expect([view.merges, view.cellAt(2, 2)]).toEqual([[], 'under']);
  });

  test('a merge replaces those it overlaps, in one step', () => {
    const { doc, model } = open({}, seededDoc());
    const view = model.view('s1');
    model.actions.merge('s1', area(1, 1, 1, 2));
    model.actions.merge('s1', area(3, 1, 3, 2));
    model.actions.merge('s1', area(5, 5, 6, 6));
    model.actions.merge('s1', area(1, 2, 3, 3));
    expect(view.merges).toEqual([area(1, 2, 3, 3), area(5, 5, 6, 6)]);
    expect(stored(doc).size).toBe(2);
    model.undo();
    expect(view.merges).toEqual([area(1, 1, 1, 2), area(3, 1, 3, 2), area(5, 5, 6, 6)]);
    model.redo();
    expect(view.merges).toEqual([area(1, 2, 3, 3), area(5, 5, 6, 6)]);
  });

  test('a merge follows its rows and columns', () => {
    const { model } = open({}, seededDoc());
    const view = model.view('s1');
    model.actions.merge('s1', area(3, 3, 5, 5));
    model.actions.insertRows('s1', 1, 2);
    model.actions.deleteCols('s1', 4, 5);
    expect(view.merges).toEqual([area(5, 3, 7, 3)]);
  });

  test('refuses one cell, an area outside the grid and a sheet that is not there', () => {
    const { model } = open({}, seededDoc());
    expect(model.actions.merge('s1', area(1, 1, 1, 1))).toEqual({ refused: 'area' });
    expect(model.actions.merge('s1', area(1, 1, 1, 27))).toEqual({ refused: 'area' });
    expect(model.actions.merge('s1', area(2, 2, 1, 1))).toEqual({ refused: 'area' });
    expect(model.actions.unmerge('s1', area(0, 1, 1, 1))).toEqual({ refused: 'area' });
    expect(model.actions.merge('none', area(1, 1, 2, 2))).toEqual({ refused: 'sheet' });
  });

  test('refuses the merge past 10,000 in the workbook', () => {
    const { doc, model } = open({}, seededDoc());
    // Stored merges count, also those that do not stand.
    doc.transact(() => {
      for (let i = 0; i < 9_999; i += 1) stored(doc).set(`gone${i}:c1`, `gone${i}:c2`);
    });
    expect(model.actions.merge('s1', area(1, 1, 2, 2))).toEqual({ done: true });
    expect(model.actions.merge('s1', area(4, 1, 5, 2))).toEqual({ refused: 'merges' });
    // One that takes the place of another adds none.
    expect(model.actions.merge('s1', area(1, 1, 3, 3))).toEqual({ done: true });
  });
});

describe('freeze', () => {
  test('sets the frozen rows and columns, tells it, and undoes it', () => {
    const { model } = open({}, seededDoc());
    const told: RawChange[] = [];
    model.subscribe((changes) => told.push(...changes));
    const frozen = () => {
      const sheet = model.raw.sheets.get('s1');
      return [sheet?.frozenRows, sheet?.frozenCols];
    };
    expect(model.actions.freeze('s1', 2, 1)).toEqual({ done: true });
    expect(frozen()).toEqual([2, 1]);
    expect(told).toContainEqual({ kind: 'sheet', sheet: 's1' });
    model.actions.freeze('s1', 0, 3);
    expect(frozen()).toEqual([0, 3]);
    model.undo();
    expect(frozen()).toEqual([2, 1]);
    model.undo();
    expect(frozen()).toEqual([0, 0]);
  });

  test('takes 0 to 1,000 whole rows and columns', () => {
    const { model } = open({}, seededDoc());
    expect(model.actions.freeze('s1', 1_000, 1_000)).toEqual({ done: true });
    expect(model.actions.freeze('s1', 1_001, 0)).toEqual({ refused: 'value' });
    expect(model.actions.freeze('s1', 0, -1)).toEqual({ refused: 'value' });
    expect(model.actions.freeze('s1', 1.5, 0)).toEqual({ refused: 'value' });
    expect(model.actions.freeze('none', 1, 1)).toEqual({ refused: 'sheet' });
  });
});
