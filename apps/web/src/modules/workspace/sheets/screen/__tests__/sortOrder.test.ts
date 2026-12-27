import { describe, expect, test } from 'bun:test';
import { leaving, sortOrder, type SortValue } from '../sortOrder';

const error = (name: string) => ({ error: name });

/** The values in the order the sort puts them. */
function sorted(values: readonly SortValue[], descending = false, locale = 'en-US'): SortValue[] {
  return sortOrder([{ values, descending }], locale).map((at) => values[at]);
}

const mixed: SortValue[] = [null, 'pear', true, 10, error('#N/A'), -2, 'Apple', false, 2.5, null, 'banana', 45_000];

describe('the order of a sort', () => {
  test('numbers by size, then texts, FALSE and TRUE, errors, and empty cells last', () => {
    expect(sorted(mixed)).toEqual([-2, 2.5, 10, 45_000, 'Apple', 'banana', 'pear', false, true, error('#N/A'), null, null]);
  });

  test('Z to A turns the kinds round, and leaves empty cells last', () => {
    expect(sorted(mixed, true)).toEqual([error('#N/A'), true, false, 'pear', 'banana', 'Apple', 45_000, 10, 2.5, -2, null, null]);
  });

  test.each([false, true])('equal rows keep their order, descending: %p', (descending) => {
    // Upper and lower case are equal, and one error is as good as another.
    for (const values of [
      ['b', 'B', 'b'],
      [1, 1, 1],
      [true, true],
      [error('#N/A'), error('#REF!'), error('#DIV/0!')],
      [null, null, null],
    ] satisfies SortValue[][]) {
      expect(sortOrder([{ values, descending }], 'en-US')).toEqual(values.map((_, i) => i));
    }
  });

  test('texts are read by the locale of the workbook, without regard to case', () => {
    expect(sorted(['zoo', 'Ähre', 'apple', 'Zebra'])).toEqual(['Ähre', 'apple', 'Zebra', 'zoo']);
    // Swedish puts the letter after z.
    expect(sorted(['zoo', 'Ähre', 'apple', 'Zebra'], false, 'sv-SE')).toEqual(['apple', 'Zebra', 'zoo', 'Ähre']);
    expect(sorted(['b', 'A', 'a', 'B'])).toEqual(['A', 'a', 'b', 'B']);
    // An accent is a difference, case is not.
    expect(sorted(['é', 'E', 'e'])).toEqual(['E', 'e', 'é']);
  });

  test('a locale nobody knows still sorts', () => {
    expect(sorted(['b', 'a'], false, 'not a locale')).toEqual(['a', 'b']);
    expect(sortOrder([{ values: ['b', 'a'], descending: false }], undefined)).toEqual([1, 0]);
  });

  test('a number typed as text is a text', () => {
    expect(sorted(['10', 9, '9'])).toEqual([9, '10', '9']);
  });

  test('a later key decides between rows that are equal in an earlier one, each in its direction', () => {
    const city: SortValue[] = ['Bandung', 'Aceh', 'Bandung', 'Aceh', null];
    const count: SortValue[] = [1, 2, 3, 1, 9];
    const order = sortOrder(
      [
        { values: city, descending: false },
        { values: count, descending: true },
      ],
      'id-ID',
    );
    expect(order).toEqual([1, 3, 2, 0, 4]);
  });

  test('no rows and no keys leave nothing to move', () => {
    expect(sortOrder([{ values: [], descending: false }], 'en-US')).toEqual([]);
    expect(sortOrder([], 'en-US')).toEqual([]);
  });

  test('rows that take no part keep their places, and the others close up around them', () => {
    const stays = (row: number) => row === 1 || row === 4;
    expect(leaving([4, 3, 2, 1, 0], stays)).toEqual([3, 1, 2, 0, 4]);
    expect(leaving([1, 0], () => true)).toEqual([0, 1]);
  });
});
