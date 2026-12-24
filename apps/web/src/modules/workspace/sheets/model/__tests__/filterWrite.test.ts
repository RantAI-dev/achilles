// Setting and changing the filter of a sheet: what is written, what is refused, and undo.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { FilterCondition, SheetFilter } from '../filterTypes';
import { done, measure, open, other, seededDoc } from './helpers';

const AREA = { top: 2, left: 2, bottom: 9, right: 5 };
const texts = (count: number, prefix = 't') => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

/** Enough cells that the action is split over time, so that others wait for it. */
const many = () => Array.from({ length: 4_500 }, (_, i) => [20 + Math.floor(i / 20), 1 + (i % 20), i] as const);

/** A seeded document, its first sheet and a way to read the stored key. */
function start() {
  const doc = seededDoc();
  const { model } = open({}, doc);
  const sheet = model.sheets()[0].id;
  const map = doc.getMap<Y.Map<unknown>>('sheets').get(sheet) as Y.Map<unknown>;
  const view = model.view(sheet);
  const ids = () => ({ top: view.rowAt(2), left: view.colAt(2), right: view.colAt(5), bottom: view.rowAt(9) });
  return { doc, model, actions: model.actions, sheet, map, view, ids, stored: () => map.get('filter') };
}

const shape = (filter: SheetFilter | null) =>
  filter && { area: filter.area, cols: Object.fromEntries(filter.cols) as Record<number, FilterCondition> };

describe('setFilter', () => {
  test('stores the ids of the corners and no condition', async () => {
    const { actions, sheet, stored, ids, view } = start();
    await done(actions.setFilter(sheet, AREA));
    expect(stored()).toEqual({ ...ids(), cols: {} });
    expect(shape(view.filter())).toEqual({ area: AREA, cols: {} });
  });

  test('an open one stores no last row, so rows added below belong to it', async () => {
    const { actions, sheet, stored, view } = start();
    await done(actions.setFilter(sheet, { ...AREA, bottom: 1_000 }, true));
    expect(Object.keys(stored() as object).sort()).toEqual(['cols', 'left', 'right', 'top']);
    await done(actions.insertRows(sheet, 1_001, 3));
    expect(view.filter()?.area.bottom).toBe(1_003);
  });

  test('a new one replaces the old one and its conditions', async () => {
    const { actions, sheet, view } = start();
    await done(actions.setFilter(sheet, AREA));
    await done(actions.setFilterColumn(sheet, 3, { hide: ['a'] }));
    await done(actions.setFilter(sheet, { top: 1, left: 1, bottom: 4, right: 3 }));
    expect(shape(view.filter())).toEqual({ area: { top: 1, left: 1, bottom: 4, right: 3 }, cols: {} });
  });

  test('null takes the key away', async () => {
    const { actions, sheet, map, view } = start();
    await done(actions.setFilter(sheet, AREA));
    await done(actions.setFilter(sheet, null));
    expect(map.has('filter')).toBe(false);
    expect(view.filter()).toBeNull();
  });

  test('writes nothing when nothing would change', async () => {
    const { doc, actions, sheet } = start();
    const first = measure(doc);
    await done(actions.setFilter(sheet, null));
    expect(first.updates).toBe(0);
    await done(actions.setFilter(sheet, AREA));
    await done(actions.setFilter(sheet, AREA));
    expect(first.updates).toBe(1);
  });

  test('refuses before anything is written, the first content included', () => {
    const doc = new Y.Doc();
    const { model } = open({}, doc);
    const sheet = model.sheets()[0].id;
    const found = measure(doc);
    expect(model.actions.setFilter('nope', AREA)).toEqual({ refused: 'sheet' });
    expect(model.actions.setFilter(sheet, { ...AREA, bottom: 1_001 })).toEqual({ refused: 'area' });
    expect(model.actions.setFilter(sheet, { ...AREA, top: 10 })).toEqual({ refused: 'area' });
    expect(model.actions.setFilterColumn(sheet, 2, { hide: [] })).toEqual({ refused: 'filter' });
    expect(model.actions.setFilter(sheet, null)).toEqual({ done: true });
    expect(found.updates).toBe(0);
  });

  test('is the first edit of an empty document', async () => {
    const doc = new Y.Doc();
    const { model } = open({}, doc);
    const sheet = model.sheets()[0].id;
    await done(model.actions.setFilter(sheet, AREA));
    expect(model.view(sheet).filter()?.area).toEqual(AREA);
  });

  test('does nothing on a page that may not edit', () => {
    const { model } = open({ editable: () => false }, seededDoc());
    const sheet = model.sheets()[0].id;
    expect(model.actions.setFilter(sheet, AREA)).toEqual({ readOnly: true });
    expect(model.actions.setFilterColumn(sheet, 2, null)).toEqual({ readOnly: true });
  });

  test.each([
    ['follows the rows it was chosen on', 1, { done: true }, { top: 1, left: 2, bottom: 8, right: 5 }],
    ['is refused when its header row is gone by its turn', 2, { refused: 'area' }, null],
  ] as const)('%s', async (_name, gone, result, area) => {
    const doc = seededDoc();
    let meanwhile: (() => Promise<void>) | null = () => other(doc, (model) => model.actions.deleteRows('s1', gone, gone));
    const pause = async () => {
      const act = meanwhile;
      meanwhile = null;
      await act?.();
    };
    const { model } = open({ pause }, doc);
    const large = model.actions.setCells('s1', many());
    const set = model.actions.setFilter('s1', AREA);
    await large;
    expect(await set).toEqual(result);
    expect(model.view('s1').filter()?.area ?? null).toEqual(area);
  });
});

describe('setFilterColumn', () => {
  async function filtered() {
    const all = start();
    await done(all.actions.setFilter(all.sheet, AREA));
    return all;
  }

  test('sets, replaces and removes the condition of one column', async () => {
    const { actions, sheet, view, stored } = await filtered();
    await done(actions.setFilterColumn(sheet, 3, { hide: ['', 'a'] }));
    await done(actions.setFilterColumn(sheet, 4, { show: ['b'], if: { is: 'gt', value: 2 } }));
    await done(actions.setFilterColumn(sheet, 3, { if: { is: 'between', value: 1, to: 2 } }));
    expect(shape(view.filter())?.cols).toEqual({ 3: { if: { is: 'between', value: 1, to: 2 } }, 4: { show: ['b'], if: { is: 'gt', value: 2 } } });
    await done(actions.setFilterColumn(sheet, 4, null));
    await done(actions.setFilterColumn(sheet, 3, null));
    expect((stored() as { cols: object }).cols).toEqual({});
  });

  test('stores only what is given, and keeps it apart from what the caller holds', async () => {
    const { actions, sheet, view, stored } = await filtered();
    const hide = ['a'];
    const condition = { hide, show: undefined, if: undefined };
    await done(actions.setFilterColumn(sheet, 3, condition));
    hide.push('b');
    condition.hide = [];
    expect(Object.values((stored() as { cols: object }).cols)).toEqual([{ hide: ['a'] }]);
    expect(Object.keys(view.filter()?.cols.get(3) as object)).toEqual(['hide']);
  });

  test('writes nothing when nothing would change', async () => {
    const { doc, actions, sheet } = await filtered();
    await done(actions.setFilterColumn(sheet, 3, { hide: ['a'] }));
    const found = measure(doc);
    await done(actions.setFilterColumn(sheet, 3, { hide: ['a'] }));
    await done(actions.setFilterColumn(sheet, 4, null));
    expect(found.updates).toBe(0);
  });

  test.each([
    ['an empty condition', {}],
    ['both lists', { hide: [], show: [] }],
    ['a text twice', { show: ['a', 'a'] }],
    ['a text too long', { hide: ['a'.repeat(256)] }],
    ['too many texts', { hide: texts(5_001) }],
    ['an empty operand', { if: { is: 'contains', value: '' } }],
    ['a number that is none', { if: { is: 'eq', value: Number.NaN } }],
    ['a date before the first day', { if: { is: 'dateIs', value: -1 } }],
    ['a date past the last day', { if: { is: 'dateIs', value: 2_958_466 } }],
  ])('refuses %s at once', async (_name, condition) => {
    const { doc, actions, sheet } = await filtered();
    const found = measure(doc);
    expect(actions.setFilterColumn(sheet, 3, condition as FilterCondition)).toEqual({ refused: 'filter' });
    expect(found.updates).toBe(0);
  });

  test('refuses a column outside the filter, and one outside the sheet', async () => {
    const { actions, sheet, doc } = await filtered();
    const found = measure(doc);
    expect(await actions.setFilterColumn(sheet, 6, { hide: [] })).toEqual({ refused: 'filter' });
    expect(actions.setFilterColumn(sheet, 27, { hide: [] })).toEqual({ refused: 'area' });
    expect(actions.setFilterColumn('nope', 1, { hide: [] })).toEqual({ refused: 'sheet' });
    expect(found.updates).toBe(0);
  });

  test('counts the texts of the whole filter', async () => {
    const { doc, actions, sheet } = await filtered();
    await done(actions.setFilterColumn(sheet, 2, { hide: texts(3_000) }));
    const found = measure(doc);
    expect(await actions.setFilterColumn(sheet, 3, { hide: texts(2_000), if: { is: 'textIs', value: 'x' } })).toEqual({ refused: 'filter' });
    expect(found.updates).toBe(0);
    await done(actions.setFilterColumn(sheet, 3, { hide: texts(2_000) }));
    // The column that is replaced counts once.
    await done(actions.setFilterColumn(sheet, 2, { show: texts(3_000, 'u') }));
  });

  test('counts the conditions and units of the columns that are not live', async () => {
    const { doc, actions, sheet, map } = await filtered();
    const held = map.get('filter') as { cols: object };
    const gone = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`gone${i}`, { show: [] }]));
    doc.transact(() => map.set('filter', { ...held, cols: gone }), 'remote');
    expect(await actions.setFilterColumn(sheet, 3, { hide: [] })).toEqual({ refused: 'filter' });
    const long = { gone: { hide: Array.from({ length: 514 }, (_, i) => String(i).padStart(255, 'x')) } };
    doc.transact(() => map.set('filter', { ...held, cols: long }), 'remote');
    expect(await actions.setFilterColumn(sheet, 3, { hide: ['y'.repeat(100)] })).toEqual({ refused: 'filter' });
  });

  test('keeps the conditions of columns that are not live', async () => {
    const { actions, sheet, view, stored } = await filtered();
    const gone = view.colAt(3) as string;
    await done(actions.setFilterColumn(sheet, 3, { hide: ['a'] }));
    await done(actions.deleteCols(sheet, 3, 3));
    expect(shape(view.filter())?.cols).toEqual({});
    await done(actions.setFilterColumn(sheet, 3, { hide: ['b'] }));
    expect((stored() as { cols: Record<string, unknown> }).cols[gone]).toEqual({ hide: ['a'] });
  });

  test('changes the column it was called on, in the filter there is at its turn', async () => {
    const { actions, sheet, view } = start();
    const large = actions.setCells(sheet, many());
    const inserted = actions.insertCols(sheet, 1, 1);
    const set = actions.setFilter(sheet, AREA);
    const changed = actions.setFilterColumn(sheet, 3, { hide: ['a'] });
    await Promise.all([large, inserted]);
    expect(await set).toEqual({ done: true });
    expect(await changed).toEqual({ done: true });
    // The filter and the column were both chosen before the column was inserted.
    expect(shape(view.filter())).toEqual({ area: { ...AREA, left: 3, right: 6 }, cols: { 4: { hide: ['a'] } } });
  });

  test('the largest filter goes in one update within rule W4, and so does its undo', async () => {
    const { doc, model, actions, sheet } = await filtered();
    const wide = Array.from({ length: 514 }, (_, i) => `${'好'.repeat(252)}${i}`);
    await done(actions.setFilterColumn(sheet, 2, { hide: wide }));
    const found = measure(doc);
    await done(actions.setFilterColumn(sheet, 2, { hide: wide.slice(1) }));
    await done(model.undo());
    expect(found.updates).toBe(2);
    expect(found.bytes).toBeLessThanOrEqual(512 * 1024);
    expect(found.items).toBeLessThanOrEqual(500);
  });
});

test('undo and redo give back the filter that was there', async () => {
  const { model, actions, sheet, view } = start();
  const seen = [shape(view.filter())];
  const note = () => seen.push(shape(view.filter()));
  await done(actions.setFilter(sheet, AREA));
  note();
  await done(actions.setFilterColumn(sheet, 3, { hide: ['a'] }));
  note();
  await done(actions.setFilter(sheet, { top: 1, left: 1, bottom: 4, right: 3 }, true));
  note();
  await done(actions.setFilter(sheet, null));
  note();
  for (let i = seen.length - 2; i >= 0; i -= 1) {
    await done(model.undo());
    expect(shape(view.filter())).toEqual(seen[i]);
  }
  for (let i = 1; i < seen.length; i += 1) {
    await done(model.redo());
    expect(shape(view.filter())).toEqual(seen[i]);
  }
});

test('undo leaves the filter that another person wrote since', async () => {
  const { doc, model, actions, sheet, view } = start();
  await done(actions.setFilter(sheet, AREA));
  await done(actions.setFilterColumn(sheet, 3, { hide: ['a'] }));
  await other(doc, (theirs) => theirs.actions.setFilterColumn(sheet, 4, { hide: ['b'] }));
  await model.undo();
  expect(shape(view.filter())).toEqual({ area: AREA, cols: { 3: { hide: ['a'] }, 4: { hide: ['b'] } } });
});
