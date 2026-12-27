// The cases the server's engine and the browser's both calculate.
import { describe, expect, test } from 'bun:test';
import cases from '@/lib/__tests__/fixtures/sheet-calc-cases.json';
import { loadCalcEngine } from '../engine';
import type { CalcBook, CalcSheet, CalcValue, SheetStyle, StoredCell } from '../types';

interface Area { top: number; left: number; bottom: number; right: number }
interface SheetCase {
  id: string; name: string; state: 'visible' | 'hidden'; color?: string; frozenRows: number; frozenCols: number;
  rows: string[]; cols: string[]; rowProps: object; colProps: object;
  cells: Record<string, number | boolean | string | { f: string; to?: string }>;
  cellStyles: Record<string, string>; merges: Area[];
}
interface Case {
  name: string; known?: string;
  workbook: { sheets: SheetCase[]; styles: object; names: { sheet?: string; name: string; formula: string }[]; locale?: string; timeZone?: string };
  values: { sheets: { id: string; cells: Record<string, CalcValue> }[] };
}

const position = (key: string) => key.split(':').map(Number) as [number, number];

/** The live ids of an axis, long enough that every position the case names has one. */
function axis(listed: string[], wanted: number) {
  const ids = listed.map((id) => id.replace(/^~/, ''));
  const deletedIds = listed.filter((id) => id.startsWith('~')).map((id) => id.slice(1));
  const live = listed.filter((id) => !id.startsWith('~'));
  while (live.length < wanted) {
    const id = `past${live.length + 1}`;
    ids.push(id);
    live.push(id);
  }
  return { ids, deletedIds, live };
}

function document(found: Case) {
  const lives = new Map<string, { rows: string[]; cols: string[] }>();
  const sheets = found.workbook.sheets.map((sheet): [string, CalcSheet] => {
    const expected = found.values.sheets.find((one) => one.id === sheet.id);
    const named = [...Object.keys(sheet.cells), ...Object.keys(expected?.cells ?? {})].map(position);
    const rows = axis(sheet.rows, Math.max(0, ...named.map(([row]) => row)));
    const cols = axis(sheet.cols, Math.max(0, ...named.map(([, col]) => col)));
    lives.set(sheet.id, { rows: rows.live, cols: cols.live });
    const at = (row: number, col: number) => `${rows.live[row - 1]}:${cols.live[col - 1]}`;
    const key = (pos: string) => at(...position(pos));
    const stored = (cell: SheetCase['cells'][string]): StoredCell => {
      if (typeof cell === 'object') return cell.to ? { f: cell.f, to: key(cell.to) } : cell.f;
      return typeof cell === 'string' && /^['=]/.test(cell) ? `'${cell}` : cell;
    };
    return [sheet.id, {
      name: sheet.name, state: sheet.state, frozenRows: sheet.frozenRows, frozenCols: sheet.frozenCols,
      rows: rows.ids, cols: cols.ids, deletedRows: rows.deletedIds, deletedCols: cols.deletedIds,
      rowProps: Object.entries(sheet.rowProps), colProps: Object.entries(sheet.colProps),
      cells: Object.entries(sheet.cells).map(([pos, cell]) => [key(pos), stored(cell)]),
      cellStyles: Object.entries(sheet.cellStyles).map(([pos, style]) => [key(pos), style]),
      merges: sheet.merges.map((area) => [at(area.top, area.left), at(area.bottom, area.right)]),
    }];
  });
  const { styles, names, locale, timeZone } = found.workbook;
  const book: CalcBook = {
    order: found.workbook.sheets.map((sheet) => sheet.id),
    styles: Object.entries(styles as Record<string, SheetStyle>),
    names: names.map((one) => [one.sheet ? `${one.sheet}/${one.name}` : one.name, one.formula]),
    locale, timeZone,
  };
  return { book, sheets, lives };
}

const close = (a: CalcValue['value'], b: CalcValue['value']) => {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), 1);
  return JSON.stringify(a) === JSON.stringify(b);
};

async function calculated(found: Case) {
  const { book, sheets, lives } = document(found);
  const engine = await loadCalcEngine();
  engine.load(book, sheets);
  const values = engine.calculate(false);
  const byPosition = new Map<string, CalcValue>();
  for (const [sheet, cells] of values) {
    const live = lives.get(sheet)!;
    for (const [key, value] of cells) {
      const [row, col] = key.split(':');
      byPosition.set(`${sheet} ${live.rows.indexOf(row) + 1}:${live.cols.indexOf(col) + 1}`, value);
    }
  }
  return byPosition;
}

describe('the shared cases through the engine in the browser', () => {
  test.each((cases.cases as unknown as Case[]).map((found) => [found.name, found] as const))('%s', async (_name, found) => {
    const got = await calculated(found);
    const want = found.values.sheets.flatMap((sheet) => Object.entries(sheet.cells).map(([pos, value]) => [`${sheet.id} ${pos}`, value] as const));
    expect([...got.keys()].sort()).toEqual(want.map(([at]) => at).sort());
    // A known case holds Excel's values, which the engine does not give; only its cells are compared.
    if (found.known) return;
    const wrong = want.filter(([at, value]) => !close(value.value, got.get(at)!.value) || value.text !== got.get(at)!.text);
    expect(wrong.map(([at, value]) => ({ at, want: value, got: got.get(at) }))).toEqual([]);
  });
});
