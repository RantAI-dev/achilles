import { describe, expect, test } from 'bun:test';
import { summarize } from '../summary';
import type { CalcValue } from '../types';

const of = (value: CalcValue['value']): CalcValue => ({ value, text: String(value) });

describe('the summary of a selection', () => {
  test('counts numbers only', () => {
    const values = [of(4), of('7'), of(true), of({ error: '#DIV/0!' }), null, of(-2), of(10)];
    expect(summarize(values)).toEqual({ count: 3, sum: 12, average: 4, min: -2, max: 10 });
  });

  test('has no average, smallest or largest without a number', () => {
    expect(summarize([of('a'), null])).toEqual({ count: 0, sum: 0, average: null, min: null, max: null });
    expect(summarize([])).toEqual({ count: 0, sum: 0, average: null, min: null, max: null });
  });

  test('takes a selection of any size', () => {
    const many = Array.from({ length: 200_000 }, (_, index) => of(index + 1));
    expect(summarize(many)).toMatchObject({ count: 200_000, min: 1, max: 200_000 });
  });
});
