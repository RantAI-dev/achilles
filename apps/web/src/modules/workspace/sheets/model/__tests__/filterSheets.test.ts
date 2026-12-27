// The filter when its sheet is deleted or duplicated (rule W3).
import { describe, expect, test } from 'bun:test';
import type * as Y from 'yjs';
import type { StoredFilter } from '../filterRule';
import type { SheetFilter } from '../filterTypes';
import { done, open, seededDoc } from './helpers';

async function start(open_ = false) {
  const doc = seededDoc();
  const { model } = open({}, doc);
  const first = model.sheets()[0].id;
  await done(model.actions.setFilter(first, { top: 2, left: 2, bottom: 9, right: 5 }, open_));
  await done(model.actions.setFilterColumn(first, 3, { hide: ['a'] }));
  await done(model.actions.setFilterColumn(first, 5, { if: { is: 'notEmpty' } }));
  const map = (id: string) => doc.getMap<Y.Map<unknown>>('sheets').get(id) as Y.Map<unknown>;
  const duplicate = async () => {
    const made = await done(model.actions.duplicateSheet(first, 'Copy'));
    return (made as { sheet: string }).sheet;
  };
  return { model, first, map, duplicate };
}

const positions = (filter: SheetFilter | null) => filter && { area: filter.area, cols: [...filter.cols] };

describe('deleting a sheet', () => {
  test('takes the key with it, and undo brings it back', async () => {
    const { model, first, map } = await start();
    await done(model.actions.addSheet('Two'));
    const stored = map(first).get('filter');
    await done(model.actions.deleteSheet(first));
    expect(map(first).has('filter')).toBe(false);
    await done(model.undo());
    expect(map(first).get('filter')).toEqual(stored);
    expect(model.view(first).filter()?.cols.size).toBe(2);
  });
});

describe('duplicating a sheet', () => {
  test('gives the copy its own filter with the ids of the copy', async () => {
    const { model, first, map, duplicate } = await start();
    const copy = await duplicate();
    expect(positions(model.view(copy).filter())).toEqual(positions(model.view(first).filter()));
    const view = model.view(copy);
    const expected: StoredFilter = {
      top: view.rowAt(2) as string,
      left: view.colAt(2) as string,
      right: view.colAt(5) as string,
      bottom: view.rowAt(9) as string,
      cols: { [view.colAt(3) as string]: { hide: ['a'] }, [view.colAt(5) as string]: { if: { is: 'notEmpty' } } },
    };
    expect(map(copy).get('filter')).toEqual(expected);
    await done(model.actions.setFilterColumn(copy, 3, null));
    expect(model.view(first).filter()?.cols.size).toBe(2);
  });

  test('keeps an open filter open', async () => {
    const { model, map, duplicate } = await start(true);
    const copy = await duplicate();
    expect((map(copy).get('filter') as StoredFilter).bottom).toBeUndefined();
    await done(model.actions.insertRows(copy, 1_001, 2));
    expect(model.view(copy).filter()?.area.bottom).toBe(1_002);
  });

  test('copies it as it reads, without what was deleted', async () => {
    const { model, first, map, duplicate } = await start();
    await done(model.actions.deleteCols(first, 5, 5));
    await done(model.actions.deleteRows(first, 9, 9));
    await done(model.actions.deleteRows(first, 1, 1));
    const copy = await duplicate();
    expect(positions(model.view(copy).filter())).toEqual({ area: { top: 1, left: 2, bottom: 7, right: 4 }, cols: [[3, { hide: ['a'] }]] });
    expect(Object.keys((map(copy).get('filter') as StoredFilter).cols)).toHaveLength(1);
  });

  test('gives the copy none when the filter reads as none', async () => {
    const { model, first, map, duplicate } = await start();
    await done(model.actions.deleteRows(first, 2, 2));
    expect(map(await duplicate()).has('filter')).toBe(false);
  });

  test('undo and redo take and give the filter of the copy with it', async () => {
    const { model, duplicate } = await start();
    const copy = await duplicate();
    await done(model.undo());
    await done(model.redo());
    expect(model.view(copy).filter()?.cols.size).toBe(2);
  });
});
