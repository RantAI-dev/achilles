import { describe, expect, it } from 'bun:test';
import { mergeEdits, moveCaret } from '../editorText';

describe('moveCaret', () => {
  const table: [string, string, number, number][] = [
    ['=A1+', '=A2+', 4, 4],
    ['=A1+B1', '=A10+B1', 6, 7],
    ['=A1+B1', '=A10+B1', 1, 1],
    ['=SUM(', '=SUM(A1', 5, 7],
    ['=SUM(A1', '=SUM(A1:B2', 7, 10],
    ['abc', 'abc', 2, 2],
    // Inside the changed part: the same distance from its nearer end.
    ['=Sheet1!A1+1', '=Sheet22!B2+1', 2, 2],
    ['=alpha+1', '=be+1', 5, 2],
  ];
  for (const [before, after, caret, expected] of table) {
    it(`${before} → ${after} with the caret at ${caret}`, () => {
      expect(moveCaret(before, after, caret)).toBe(expected);
    });
  }
});

describe('mergeEdits', () => {
  it('keeps both changes when they do not touch', () => {
    expect(mergeEdits('=A1+', '=A1+か', '=A2+')).toBe('=A2+か');
    expect(mergeEdits('x+A1', 'かx+A1', 'x+A22')).toBe('かx+A22');
  });

  it('keeps what is being typed when they do', () => {
    expect(mergeEdits('abc', 'aXc', 'aYc')).toBe('aXc');
  });
});
