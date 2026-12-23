// Rule R10.
import { describe, expect, test } from 'bun:test';
import { formatNumber, numberParagraphs, type Numbered } from '../numbering';

const item = (level = 0, extra: Partial<Numbered> = {}): Numbered => ({ level, list: 'number', numbering: '1.', start: 1, ...extra });
const none = (level = 0): Numbered => item(level, { list: 'none' });

describe('numbering', () => {
  test('one list goes on while level, numbering and start stay', () => {
    expect(numberParagraphs([item(), item(), item()])).toEqual([1, 2, 3]);
    expect(numberParagraphs([item(0, { start: 4 }), item(0, { start: 4 }), item(0, { start: 4 })])).toEqual([4, 5, 6]);
  });

  test('another start or numbering, or a paragraph without number, begins a list', () => {
    expect(numberParagraphs([item(), item(0, { start: 7 }), item(0, { start: 7 }), item()])).toEqual([1, 7, 8, 1]);
    expect(numberParagraphs([item(), item(0, { numbering: 'a.' }), item()])).toEqual([1, 1, 1]);
    expect(numberParagraphs([item(), none(), item()])).toEqual([1, null, 1]);
    expect(numberParagraphs([item(), item(0, { list: 'bullet' }), item()])).toEqual([1, null, 1]);
  });

  test('deeper levels are passed over, a lower one begins a list', () => {
    expect(numberParagraphs([item(), item(1), none(2), item(1), item()])).toEqual([1, 1, null, 2, 2]);
    expect(numberParagraphs([item(1), item(), item(1)])).toEqual([1, 1, 1]);
    expect(numberParagraphs([item(2), item(2), item(1), item(2)])).toEqual([1, 2, 1, 1]);
  });

  test('letters and Roman numbers, digits above 3999', () => {
    expect([1, 26, 27, 28, 52, 53, 3999, 4000].map((n) => formatNumber(n, 'a.'))).toEqual([
      'a.', 'z.', 'aa.', 'bb.', 'zz.', 'aaa.', `${'u'.repeat(154)}.`, '4000.',
    ]);
    expect([formatNumber(2, 'A)'), formatNumber(2, 'a)'), formatNumber(2, 'A.'), formatNumber(12, '1)')]).toEqual(['B)', 'b)', 'B.', '12)']);
    expect([1, 4, 9, 14, 1999, 3999, 4000].map((n) => formatNumber(n, 'i.'))).toEqual(['i.', 'iv.', 'ix.', 'xiv.', 'mcmxcix.', 'mmmcmxcix.', '4000.']);
    expect(formatNumber(40, 'I.')).toBe('XL.');
  });
});
