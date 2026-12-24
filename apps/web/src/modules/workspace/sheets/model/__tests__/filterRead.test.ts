// How the model reads the filter of a sheet: the stored value and rule R10 (docs/sheets.md). The
// area cases are read by achilles-sheets too.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { FilterCondition, SheetFilter } from '../filterTypes';
import type { RawChange } from '../types';
import cases from '../../../../../lib/__tests__/fixtures/sheet-filter-area-cases.json';
import { done, open, seededDoc } from './helpers';

/** A sheet `f` of the rows `r1..` and the columns `c1..` that holds `filter` as it is. */
function filtered(filter: unknown, deletedRows: string[] = [], deletedCols: string[] = [], rows = cases.rows, cols = cases.cols) {
  const doc = seededDoc();
  const sheet = new Y.Map<unknown>();
  const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i + 1}`);
  doc.transact(() => {
    doc.getMap('sheets').set('f', sheet);
    const lists = { rows: ids('r', rows), cols: ids('c', cols), deletedRows, deletedCols };
    for (const [key, held] of Object.entries(lists)) sheet.set(key, Y.Array.from([Y.Array.from(held)]));
    for (const key of ['rowProps', 'colProps', 'cells', 'cellStyles']) sheet.set(key, new Y.Array());
    sheet.set('merges', new Y.Map());
    sheet.set('filter', filter);
    doc.getArray('order').push(['f']);
  }, 'remote');
  const { model } = open({}, doc);
  return { doc, model, sheet, view: model.view('f') };
}

const shape = (filter: SheetFilter | null) =>
  filter && {
    area: [filter.area.top, filter.area.left, filter.area.bottom, filter.area.right],
    cols: [...filter.cols.keys()].sort((a, b) => a - b),
  };

const plain = { top: 'r2', left: 'c2', right: 'c4', cols: {} };

describe('rule R10', () => {
  test.each(cases.cases)('$name', ({ filter, deletedRows, deletedCols, expected }) => {
    expect(shape(filtered(filter, deletedRows, deletedCols).view.filter())).toEqual(expected);
  });

  test('gives the condition of each column as it is stored', () => {
    const cols: Record<string, FilterCondition> = { c3: { hide: ['', 'a'], if: { is: 'between', value: 1, to: 2 } }, c2: { show: [] } };
    const filter = filtered({ ...plain, cols }).view.filter();
    expect(filter?.cols.get(3)).toEqual(cols.c3);
    expect(filter?.cols.get(2)).toEqual({ show: [] });
  });

  test('a sheet without the key has none', () => {
    const { model } = open({}, seededDoc());
    expect(model.view(model.sheets()[0].id).filter()).toBeNull();
  });
});

const conditions = (cols: unknown) => ({ ...plain, cols });
const many = (count: number, of: (i: number) => string) => Array.from({ length: count }, (_, i) => of(i));

describe('a value that breaks a rule of the contract reads as none', () => {
  test.each([
    ['a text', 'r2'],
    ['another key', { ...plain, hidden: true }],
    ['no columns', { top: 'r2', left: 'c2', right: 'c4' }],
    ['a row id that is no id', { ...plain, top: 'r:2' }],
    ['a list and another list', conditions({ c2: { hide: [], show: [] } })],
    ['an empty condition', conditions({ c2: {} })],
    ['a text twice', conditions({ c2: { hide: ['a', 'a'] } })],
    ['a text too long', conditions({ c2: { hide: ['a'.repeat(256)] } })],
    ['too many texts', conditions({ c2: { hide: many(2_501, String) }, c3: { hide: many(2_500, String) } })],
    ['too many conditions', conditions(Object.fromEntries(many(257, (i) => `c${i}`).map((id) => [id, { show: [] }])))],
    ['an unknown test', conditions({ c2: { if: { is: 'like', value: 'a' } } })],
    ['a test without its operand', conditions({ c2: { if: { is: 'eq' } } })],
    ['a date that is no day', conditions({ c2: { if: { is: 'dateIs', value: 1.5 } } })],
  ])('%s', (_name, value) => {
    expect(filtered(value).view.filter()).toBeNull();
  });

  test('exactly the limit of texts is read', () => {
    const cols = { c2: { hide: many(2_500, String) }, c3: { hide: many(2_500, String) } };
    expect(filtered(conditions(cols)).view.filter()).not.toBeNull();
  });
});

describe('the same object while nothing about it changed', () => {
  test('through edits of cells and rows added below a filter that ends', async () => {
    const { model, view } = filtered({ ...plain, bottom: 'r5' });
    const first = view.filter();
    expect(view.filter()).toBe(first);
    await done(model.actions.setCells('f', [[3, 2, 'x']]));
    await done(model.actions.insertRows('f', 7, 2));
    await done(model.actions.hideRows('f', 3, 3));
    expect(view.filter()).toBe(first);
  });

  test('another one when the rows of it change', async () => {
    const { model, view } = filtered(plain);
    const first = view.filter();
    await done(model.actions.insertRows('f', 7, 2));
    expect(shape(view.filter())).toEqual({ area: [2, 2, 8, 4], cols: [] });
    expect(view.filter()).not.toBe(first);
  });

  test('another one when a condition changes, or a column of one moves', async () => {
    const { model, view, sheet, doc } = filtered({ ...plain, cols: { c3: { hide: ['a'] } } });
    const first = view.filter();
    doc.transact(() => sheet.set('filter', { ...plain, cols: { c3: { hide: ['b'] } } }), 'remote');
    const second = view.filter();
    expect(second).not.toBe(first);
    expect(second?.cols.get(3)).toEqual({ hide: ['b'] });
    await done(model.actions.insertCols('f', 1, 1));
    expect(shape(view.filter())).toEqual({ area: [2, 3, 6, 5], cols: [4] });
  });
});

test('a filter another person sets arrives as a change of the sheet', async () => {
  const { doc, model, view } = filtered(plain);
  expect(view.filter()).not.toBeNull();
  const heard: [RawChange[], string][] = [];
  model.subscribe((changes, origin) => heard.push([changes, origin]));
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(doc));
  (theirs.getMap<Y.Map<unknown>>('sheets').get('f') as Y.Map<unknown>).set('filter', { ...plain, top: 'r3' });
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(theirs, Y.encodeStateVector(doc)), 'remote');
  expect(heard).toEqual([[[{ kind: 'sheet', sheet: 'f' }], 'other']]);
  expect(shape(view.filter())).toEqual({ area: [3, 2, 6, 4], cols: [] });
});
