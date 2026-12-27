import { describe, expect, test } from 'bun:test';
import { exitCode, orderOf, rowsOf, words, type Pair } from '../judge.ts';
import type { CaseId, CaseValues } from '../values.ts';

/** As fixed before the first run, written out again so that a changed limit is seen here. */
const FIXED = {
  a: { gone: 1000, stretched: 1000, filled: 2 },
  b: { gone: 1000, filled: 2, firstPicture: 1000, sharp: 3000, frozen: 2000 },
  c: { firstSound: 500, firstPicture: 1000, fullHeight: 5000, gone: 500 },
  d: { gone: 1000, filled: 2, frozen: 4000, fullHeight: 5000 },
};

const side = (own: CaseValues['own'] = {}, more: Partial<CaseValues> = {}): CaseValues => ({
  own, others: { frozen: 0, gone: 0 }, lost: [], ...more,
});
const pair = (id: CaseId, reference: CaseValues, candidate: CaseValues): Pair => ({
  reference: { [id]: reference }, candidate: { [id]: candidate },
});
const row = (pairs: Pair[], id: CaseId, name: string) => rowsOf(pairs, [id]).find((r) => r.name === name)!;
const gone = (reference: CaseValues['own'][string], candidate: CaseValues['own'][string]) =>
  pair('a', side({ gone: reference }), side({ gone: candidate }));

describe('a row beside the reference', () => {
  test('is inside up to its limit and outside one above it', () => {
    for (const [id, limits] of Object.entries(FIXED) as [CaseId, Record<string, number>][]) {
      for (const [name, limit] of Object.entries(limits)) {
        const at = (value: number) => row([pair(id, side({ [name]: 100 }), side({ [name]: value }))], id, name).verdict;
        expect([id, name, at(100 + limit), at(101 + limit)]).toEqual([id, name, 'inside', 'outside']);
      }
    }
  });

  test('counts never of the candidate as worse, and never of both as nothing good', () => {
    expect(row([gone(10, null)], 'a', 'gone').verdict).toBe('outside');
    expect(row([gone(null, 10)], 'a', 'gone').verdict).toBe('inside');
    expect(row([gone(null, null)], 'a', 'gone').verdict).toBe('both');
  });

  test('takes the median of the differences of the pairs, and only three of them give a verdict', () => {
    const three = [gone(0, 0), gone(0, 5000), gone(0, 5000)];
    expect(words(row(three, 'a', 'gone'), 3)).toBe('worse');
    expect(words(row([gone(0, 0), gone(0, 0), gone(0, null)], 'a', 'gone'), 3)).toBe('not worse');
    expect(words(row([gone(0, 0)], 'a', 'gone'), 1)).toBe('inside, one pair');
    expect(words(row([gone(0, 5000)], 'a', 'gone'), 1)).toBe('outside, one pair');
  });

  test('is not measured when one pair has no number', () => {
    const missing = { missing: 'why' };
    expect(row([gone(0, 0), gone(0, missing), gone(0, 0)], 'a', 'gone').verdict).toBe('not measured');
    expect(row([gone(missing, 0)], 'a', 'gone').verdict).toBe('not measured');
    expect(row([{ reference: { a: side({ gone: 0 }) }, candidate: {} }], 'a', 'gone').verdict).toBe('not measured');
  });
});

describe('a row of each server by itself', () => {
  const verdict = (name: 'frozen' | 'gone', reference: number, candidate: number) =>
    row([pair('a', side({}, { others: { frozen: 0, gone: 0, [name]: reference } }),
      side({}, { others: { frozen: 0, gone: 0, [name]: candidate } }))], 'a', `ben and cleo ${name}`).verdict;

  test('has its limit between ben and cleo', () => {
    expect([verdict('frozen', 0, 500), verdict('frozen', 0, 501)]).toEqual(['inside', 'outside']);
    expect([verdict('gone', 0, 200), verdict('gone', 0, 201)]).toEqual(['inside', 'outside']);
  });

  test('says both when the reference breaks it too, up to the same limit above the reference', () => {
    expect([verdict('frozen', 501, 1001), verdict('frozen', 501, 1002)]).toEqual(['both', 'outside']);
    expect([verdict('gone', 201, 401), verdict('gone', 201, 402)]).toEqual(['both', 'outside']);
    expect(verdict('frozen', 501, 0)).toBe('inside');
  });

  test('allows no disconnect in any pair', () => {
    const lost = (reference: string[], candidate: string[]) =>
      row([pair('a', side(), side()), pair('a', side({}, { lost: reference }), side({}, { lost: candidate }))], 'a', 'disconnected').verdict;
    expect(lost([], [])).toBe('inside');
    expect(lost([], ['ana reconnecting'])).toBe('outside');
    expect(lost(['ana signalReconnecting'], ['ana reconnecting'])).toBe('both');
    expect(lost(['ben disconnected'], ['ana reconnecting'])).toBe('outside');
  });
});

describe('a candidate that is never there', () => {
  const rows: [string, (reference: number | null, candidate: number | null) => Pair][] = [
    ['gone', gone],
    ['ben and cleo gone', (reference, candidate) => pair('a',
      side({}, { others: { frozen: 0, gone: reference } }), side({}, { others: { frozen: 0, gone: candidate } }))],
  ];

  test('is outside when the reference is there in the middle, whatever the pairs say one by one', () => {
    for (const [name, of] of rows) {
      // The differences are never, 0 and 0.
      expect(row([of(900, null), of(null, null), of(900, 900)], 'a', name).verdict).toBe('outside');
    }
  });

  test('is not measured when the middle of an even count is no number', () => {
    for (const [name, of] of rows) {
      const found = row([of(900, null), of(null, 900)], 'a', name);
      expect([found.verdict, found.diff]).toEqual(['not measured', undefined]);
    }
  });
});

test('the exit code is 0 only when there are rows and every one is inside', () => {
  expect(exitCode([])).toBe(2);
  expect(exitCode(rowsOf([gone(null, null)], ['a']).filter((r) => r.name === 'gone'))).toBe(2);
  const inside = rowsOf([gone(0, 0)], ['a']).filter((r) => r.name === 'gone');
  expect([exitCode(inside), exitCode(inside, true)]).toEqual([0, 2]);
});

test('the exit code puts outside before not measured', () => {
  const rows = (...pairs: Pair[]) => rowsOf(pairs, ['a']).filter((r) => r.name === 'gone' || r.name === 'filled');
  const full = (gone: number | { missing: string }, filled: number) =>
    pair('a', side({ gone: 0, filled: 0 }), side({ gone, filled }));
  expect(exitCode(rows(full(0, 0)))).toBe(0);
  expect(exitCode(rows(full({ missing: 'why' }, 0)))).toBe(2);
  expect(exitCode(rows(full({ missing: 'why' }, 3)))).toBe(1);
});

test('the order of the sides turns in each pair', () => {
  expect([1, 2, 3].map(orderOf)).toEqual([['reference', 'candidate'], ['candidate', 'reference'], ['reference', 'candidate']]);
});
