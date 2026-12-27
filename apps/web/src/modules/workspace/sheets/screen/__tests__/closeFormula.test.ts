import { describe, expect, it } from 'bun:test';
import { closeFormula } from '../closeFormula';

describe('a formula finished on Enter', () => {
  it.each([
    ['=SUM(A1:A2', '=SUM(A1:A2)'],
    ['=IF(A1>0,"yes', '=IF(A1>0,"yes")'],
    ['=SUM(ABS(MAX(A1', '=SUM(ABS(MAX(A1)))'],
    ['=A1&"open', '=A1&"open"'],
    // A quote that is doubled is one quote of the text.
    ['=LEN("a ""(', '=LEN("a ""(")'],
    ['=LEN("a""', '=LEN("a""")'],
  ])('closes %s', (typed, finished) => {
    expect(closeFormula(typed)).toBe(finished);
  });

  it.each([
    ['=SUM(A1:A2)'],
    ['=1+'],
    // A bracket in a text or in a sheet name opens nothing.
    ['=A1&"("'],
    ["='Plan (draft'!A1"],
    ["='It''s (new'!A1"],
    // One too many stays for the person to see.
    ['=SUM(A1))'],
    ['=A1)'],
    // The end of a sheet name cannot be guessed.
    ["=SUM('Plan"],
  ])('leaves %s as it is', (typed) => {
    expect(closeFormula(typed)).toBe(typed);
  });

  it.each([
    ['=A1)+SUM(B1', '=A1)+SUM(B1)'],
    ["=SUM('A (1'!B2", "=SUM('A (1'!B2)"],
    ['=SUM("\'",(A1', '=SUM("\'",(A1))'],
  ])('counts only what is open in %s', (typed, finished) => {
    expect(closeFormula(typed)).toBe(finished);
  });
});
