import { describe, expect, it } from 'bun:test';
import { evaluateCell } from '../../modules/workspace/evaluateCell';

describe('evaluateCell', () => {
  it('shows text as it is and the result of a formula', () => {
    const cells = { A1: 'Total', B1: '2', B2: '3', B3: '=SUM(B1:B2)', B4: '=AVERAGE(B1:B2)', B5: '=B3*2' };
    expect(evaluateCell('A1', cells)).toBe('Total');
    expect(evaluateCell('B3', cells)).toBe('5');
    expect(evaluateCell('B4', cells)).toBe('2.5');
    expect(evaluateCell('B5', cells)).toBe('10');
  });

  it('a formula that comes back to itself is a cycle, also through another cell or a range', () => {
    expect(evaluateCell('A1', { A1: '=A1' })).toBe('#CYCLE');
    expect(evaluateCell('A1', { A1: '=B1+1', B1: '=A1+1' })).toBe('#CYCLE');
    expect(evaluateCell('A3', { A1: '1', A2: '2', A3: '=SUM(A1:A3)' })).toBe('#CYCLE');
  });

  it('an error in a cell a formula reads is shown, not counted as zero', () => {
    const cells = { A1: '=NOPE(1)', A2: '5', A3: '=SUM(A1:A2)', A4: '=AVERAGE(A1:A2)', A5: '=A1+A2' };
    for (const ref of ['A3', 'A4', 'A5']) expect(evaluateCell(ref, cells)).toBe('#FORMULA');
  });

  it('a long chain of formulas is not a cycle', () => {
    const cells: Record<string, string> = { A1: '1' };
    for (let row = 2; row <= 12; row += 1) cells[`A${row}`] = `=A${row - 1}+1`;
    expect(evaluateCell('A12', cells)).toBe('12');
  });
});
