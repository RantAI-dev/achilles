import { describe, expect, test } from 'bun:test';
import cases from '@/lib/__tests__/fixtures/sheet-calc-cases.json';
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
