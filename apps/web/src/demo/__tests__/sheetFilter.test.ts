// The filter of a sheet in the demo: what its value may be, as the server has it, and its limits.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { baseDoc, change, copyOf, type Edit, judged, sheetOf, takes } from './sheetRulesSupport';

const base = baseDoc();
const write =
  (filter: unknown): Edit =>
  (doc) =>
    void sheetOf(doc).set('filter', filter);
const judge = (label: string, filter: unknown, valid: boolean) => expect([label, judged(base, write(filter))]).toEqual([label, valid]);

const filter = (cols: Record<string, unknown>) => ({ top: 'r1', left: 'c1', right: 'c3', cols });
const texts = (count: number) => Array.from({ length: count }, (_, at) => String(at));
const contains = (value: string) => ({ if: { is: 'contains', value } });

describe('the filter of a sheet', () => {
  test('takes every key and every test with its operands', () => {
    judge('no condition', filter({}), true);
    judge('a last row and ids of 16 characters', { ...filter({ ['Zz-_'.repeat(4)]: { hide: [] } }), bottom: 'r'.repeat(16) }, true);
    judge('lists', filter({ c1: { hide: ['', 'a', 'A'] }, c2: { show: ['a'] } }), true);
    judge('a list and a test', filter({ c1: { show: ['a'], if: { is: 'textIs', value: 'a' } } }), true);
    for (const condition of [
      { is: 'empty' },
      { is: 'notEmpty' },
      ...['contains', 'notContains', 'startsWith', 'endsWith', 'textIs'].map((is) => ({ is, value: 'a'.repeat(255) })),
      ...['eq', 'ne', 'gt', 'ge', 'lt', 'le'].map((is) => ({ is, value: -1.5 })),
      ...['between', 'notBetween'].map((is) => ({ is, value: 2, to: 1 })),
      ...['dateIs', 'dateBefore', 'dateAfter'].flatMap((is) => [0, 2_958_465].map((value) => ({ is, value }))),
    ]) {
      judge(JSON.stringify(condition), filter({ c1: { if: condition } }), true);
    }
  });

  test('refuses another shape, key, id or operand', () => {
    const { cols: _cols, ...noCols } = filter({});
    for (const bad of [null, 'r1', 1, [], {}, noCols, { ...filter({}), more: 1 }, filter([] as never)]) {
      judge(JSON.stringify(bad), bad, false);
    }
    for (const key of ['top', 'left', 'right', 'bottom']) {
      for (const id of ['', 'r:1', 'a'.repeat(17), 1, null]) judge(`${key} ${String(id)}`, { ...filter({}), [key]: id }, false);
    }
    judge('a column that is no id', filter({ 'c 1': { hide: [] } }), false);
    for (const condition of [null, 'a', [], {}, { only: [] }, { hide: [], show: [] }, { hide: 'a' }, { show: {} }]) {
      judge(JSON.stringify(condition), filter({ c1: condition }), false);
    }
    for (const list of [[1], [null], [['a']], ['a', 'b', 'a'], ['', ''], ['a'.repeat(256)], ['\u{1F600}'.repeat(128)]]) {
      judge(`hide ${JSON.stringify(list).slice(0, 20)}`, filter({ c1: { hide: list } }), false);
      judge(`show ${JSON.stringify(list).slice(0, 20)}`, filter({ c1: { show: list } }), false);
    }
    for (const condition of [
      'empty',
      {},
      { value: 'a' },
      { is: 1 },
      { is: 'matches', value: 'a' },
      { is: 'empty', value: 'a' },
      { is: 'notEmpty', to: 1 },
      { is: 'contains' },
      { is: 'contains', value: '' },
      { is: 'contains', value: 1 },
      { is: 'contains', value: 'a'.repeat(256) },
      { is: 'textIs', value: 'a', to: 'b' },
      { is: 'eq', value: '1' },
      { is: 'eq', value: true },
      { is: 'eq', value: 1, to: 2 },
      { is: 'eq', value: 1, and: 2 },
      { is: 'eq', to: 1 },
      { is: 'between', value: 1 },
      { is: 'between', to: 1 },
      { is: 'between', value: 1, to: '2' },
      { is: 'dateIs', value: 1.5 },
      { is: 'dateBefore', value: -1 },
      { is: 'dateAfter', value: 2_958_466 },
    ]) {
      judge(JSON.stringify(condition).slice(0, 60), filter({ c1: { if: condition } }), false);
    }
  });

  test('is set, replaced and deleted', () => {
    const doc = copyOf(base);
    for (const edit of [write(filter({})), write(filter({ c1: { hide: ['a'] } })), ((d) => sheetOf(d).delete('filter')) as Edit]) {
      const next = copyOf(doc, 7);
      const update = change(next, edit);
      expect(takes(doc, update)).toBe(true);
      Y.applyUpdate(doc, update);
    }
  });

  test('is a value and not a shared type', () => {
    judge('a map', new Y.Map(), false);
    judge('a list', new Y.Array(), false);
  });

  test('has at most 256 conditions', () => {
    const cols = (count: number) => Object.fromEntries(texts(count).map((at) => [`k${at}`, { hide: [] }]));
    judge('256', filter(cols(256)), true);
    judge('257', filter(cols(257)), false);
  });

  test('has at most 5,000 texts, those of its lists and of its if together', () => {
    judge('5,000 listed', filter({ c1: { hide: texts(5_000) } }), true);
    judge('5,001 listed', filter({ c1: { hide: texts(5_001) } }), false);
    judge('two lists', filter({ c1: { hide: texts(2_500) }, c2: { show: texts(2_501) } }), false);
    judge('with if', filter({ c1: { hide: texts(4_999) }, c2: contains('x') }), true);
    judge('if past', filter({ c1: { hide: texts(5_000) }, c2: contains('x') }), false);
  });

  test('has at most 131,072 units of text', () => {
    // 514 texts of 255 units and one more make the whole.
    const full = texts(514).map((at) => at.padStart(255, '0'));
    const withLast = (last: string) => filter({ c1: { hide: [...full, last] } });
    judge('131,072 units', withLast('ab'), true);
    judge('one unit more', withLast('abc'), false);
    judge('a pair to the limit', withLast('\u{1F600}'), true);
    judge('a pair past it', withLast('\u{1F600}a'), false);
    judge('the if past it', filter({ c1: { hide: full }, c2: contains('abc') }), false);
  });

  test('has finite numbers and no bigint', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1n, undefined]) {
      for (const condition of [{ is: 'eq', value: bad }, { is: 'between', value: bad, to: 1 }, { is: 'between', value: 1, to: bad }, { is: 'dateIs', value: bad }]) {
        judge(`${condition.is} ${String(bad)}`, filter({ c1: { if: condition } }), false);
      }
    }
    judge('a last row that is undefined', { ...filter({}), bottom: undefined }, false);
  });
});
