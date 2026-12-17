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

  it('an unknown formula says so, also when it names a cell in a cycle', () => {
    expect(evaluateCell('B1', { A1: '=A1', B1: '=NOPE(A1)' })).toBe('#FORMULA');
  });

  it('reads each cell once, so a sheet where every cell adds the one before twice is quick', () => {
    const refs = ['A', 'B', 'C', 'D', 'E'].flatMap((col) => [1, 2, 3, 4, 5, 6, 7].map((row) => `${col}${row}`));
    const reads = new Map<string, number>();
    const cells = new Proxy(
      Object.fromEntries(refs.map((ref, i) => [ref, i === 0 ? '1' : `=${refs[i - 1]}+${refs[i - 1]}`])),
      {
        get(target, ref: string) {
          const count = (reads.get(ref) ?? 0) + 1;
          if (count > 5) throw new Error(`${ref} was read again and again`);
          reads.set(ref, count);
          return target[ref];
        },
      }
    );
    expect(evaluateCell('E7', cells)).toBe(String(2 ** 34));
  });

  it('a long chain of formulas is not a cycle', () => {
    const cells: Record<string, string> = { A1: '1' };
    for (let row = 2; row <= 12; row += 1) cells[`A${row}`] = `=A${row - 1}+1`;
    expect(evaluateCell('A12', cells)).toBe('12');
  });
});
