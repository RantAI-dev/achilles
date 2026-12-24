import { expect, test } from 'bun:test';
import { besideLimit } from '../besideLimit';

test('a number gets further digits only when rounding puts it on the other side of its limit', () => {
  expect(besideLimit('4000', 4000.4, 4000)).toBe('4000.4');
  expect(besideLimit('4000', 4000.04, 4000)).toBe('4000.04');
  expect(besideLimit('2.0', 2.04, 2)).toBe('2.04');
  expect(besideLimit('4001', 4000.6, 4000)).toBe('4001');
  // At the limit is inside, and so is what is rounded up to it.
  expect(besideLimit('4000', 4000, 4000)).toBe('4000');
  expect(besideLimit('4000', 3999.6, 4000)).toBe('4000');
  // A limit that is not whole can also make a number inside look outside.
  expect(besideLimit('4', 3.6, 3.7)).toBe('3.6');
});
