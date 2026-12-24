import { describe, expect, test } from 'bun:test';
import cases from '@/lib/__tests__/fixtures/sheet-calc-cases.json';
import { loadCalcEngine } from '../engine';
import { provisionalValue } from '../provisional';

interface Case {
  name: string;
  workbook: { sheets: { id: string; cells: Record<string, unknown> }[]; locale?: string };
  values: { sheets: { id: string; cells: Record<string, { text: string }> }[] };
}

// A plain number with the general format must not change its text when the engine answers.
describe('a plain number before the engine answers', () => {
  const general = (cases.cases as unknown as Case[]).filter((found) => found.name.startsWith('general numbers'));

  test.each(general.map((found) => [found.name, found] as const))('%s', (_name, found) => {
    const rows = found.workbook.sheets.flatMap((sheet, at) =>
      Object.entries(sheet.cells).flatMap(([pos, cell]) =>
        typeof cell === 'number'
          ? [{ pos, shown: provisionalValue(cell, found.workbook.locale).text, want: found.values.sheets[at].cells[pos].text }]
          : [],
      ),
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((row) => row.shown !== row.want)).toEqual([]);
  });
});

test('the largest doubles are no infinity, and minus zero is zero', () => {
  const shown = (value: number) => provisionalValue(value, undefined).text;
  expect([Number.MAX_VALUE, -Number.MAX_VALUE, -0].map(shown)).toEqual(['1.7976931349E+308', '-1.7976931349E+308', '0']);
});

test('the engine reads a number as the page holds it', async () => {
  const numbers = [-925825414446.4999, 954367608278774.1, 0.1, 1.7976931348623157e308, 5e-324];
  const engine = await loadCalcEngine();
  engine.load({ order: ['s1'], styles: [], names: [] }, [['s1', {
    name: 'Sheet1', state: 'visible', frozenRows: 0, frozenCols: 0, rows: ['r1'], cols: numbers.map((_, at) => `c${at}`),
    deletedRows: [], deletedCols: [], rowProps: [], colProps: [], cellStyles: [], merges: [],
    cells: numbers.map((number, at) => [`r1:c${at}`, number]),
  }]]);
  const cells = new Map(engine.calculate(false).get('s1'));
  expect(numbers.map((_, at) => cells.get(`r1:c${at}`)?.value)).toEqual(numbers);
  expect(cells.get('r1:c0')?.text).toBe(provisionalValue(numbers[0], undefined).text);
});
