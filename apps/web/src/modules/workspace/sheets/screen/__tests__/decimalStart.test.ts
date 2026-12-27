import { describe, expect, test } from 'bun:test';
import { decimalStart } from '../format/numberChoices';

describe('where a step of decimals starts', () => {
  const number = (text: string) => ({ text, kind: 'number' });

  test('the format of the cell, where it has one', () => {
    expect(decimalStart('#,##0.00', number('1.5'))).toBe('#,##0.00');
  });

  test('the decimals its number shows, with the point or the comma of the locale', () => {
    expect([decimalStart(undefined, number('1.25')), decimalStart('general', number('-0,5')), decimalStart(undefined, number('1,5E+20'))]).toEqual([
      '0.00',
      '0.0',
      '0.0E+00',
    ]);
  });

  test('General where no number is shown', () => {
    expect([decimalStart(undefined, { text: '1.5', kind: 'text' }), decimalStart(undefined, null)]).toEqual(['general', 'general']);
  });
});
