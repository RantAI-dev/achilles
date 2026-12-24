import { expect, test } from 'bun:test';
import { median } from '../median';

test('the median is the middle value, however the values are ordered', () => {
  expect(median([30, -5, 100])).toBe(30);
  expect(median([100, 10, 40, 20])).toBe(30);
  expect(median([])).toBe(undefined);
});

test('never is worse than every number and not measured is no value', () => {
  expect(median([null, 1, 2])).toBe(2);
  expect(median([null, 1])).toBe(null);
  expect(median([null, null, 1])).toBe(null);
  expect(median([undefined, 3, Number.NaN, 5])).toBe(4);
  expect(median([undefined])).toBe(undefined);
});
