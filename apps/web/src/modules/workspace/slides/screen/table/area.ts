// Which cells of a table are meant, and where its lines lie. Rows and columns are counted among the
// live ones, as the reader shows them; a spot names them by their ids, which stay when lines move.
import type { TableBox, TableCell } from '../../deck';
import type { CellArea, CellAt, CellFormat } from '../../model/actions';
import type { LineValue } from '../../model/styleValues';

/** Rows and columns by their places, all four in. */
export interface Rect { r1: number; c1: number; r2: number; c2: number }

const meets = ({ r1, c1, r2, c2 }: Rect, { row, col, rowSpan, colSpan }: TableCell) =>
  row <= r2 && r1 < row + rowSpan && col <= c2 && c1 < col + colSpan;

/** The cell that is shown at a place: a covered place shows the cell that covers it. */
export const shownAt = (table: TableBox, row: number, col: number): TableCell | undefined =>
  table.cells.find((cell) => meets({ r1: row, c1: col, r2: row, c2: col }, cell));

export const spotAt = (table: TableBox, row: number, col: number): CellAt => [table.rows[row].id, table.cols[col].id];

/** `null` when the row or the column is gone. */
export function placeOf(table: TableBox, [row, col]: CellAt): [row: number, col: number] | null {
  const r = table.rows.findIndex((found) => found.id === row);
  const c = table.cols.findIndex((found) => found.id === col);
  return r < 0 || c < 0 ? null : [r, c];
}

/** The rectangle between two spots, grown until it holds whole every merge it touches. */
export function rectOf(table: TableBox, from: CellAt, to: CellAt): Rect | null {
  const [a, b] = [placeOf(table, from), placeOf(table, to)];
  if (!a || !b) return null;
  let rect: Rect = { r1: Math.min(a[0], b[0]), c1: Math.min(a[1], b[1]), r2: Math.max(a[0], b[0]), c2: Math.max(a[1], b[1]) };
  for (let grew = true; grew; ) {
    grew = false;
    for (const cell of table.cells) {
      const { r1, c1, r2, c2 } = rect;
      if (!meets(rect, cell)) continue;
      const next = { r1: Math.min(r1, cell.row), c1: Math.min(c1, cell.col), r2: Math.max(r2, cell.row + cell.rowSpan - 1), c2: Math.max(c2, cell.col + cell.colSpan - 1) };
      if (next.r1 === r1 && next.c1 === c1 && next.r2 === r2 && next.c2 === c2) continue;
      rect = next;
      grew = true;
    }
  }
  return rect;
}

export const areaOf = (table: TableBox, { r1, c1, r2, c2 }: Rect): CellArea => ({ from: spotAt(table, r1, c1), to: spotAt(table, r2, c2) });
export const cellsIn = (table: TableBox, rect: Rect) => table.cells.filter((cell) => meets(rect, cell));

/** The shown cell next to this one; `by` is one step across or down. */
export function beside(table: TableBox, { row, col, rowSpan, colSpan }: TableCell, [across, down]: readonly [number, number]) {
  const next = (at: number, span: number, by: number) => (by > 0 ? at + span : at + by);
  return shownAt(table, next(row, rowSpan, down), next(col, colSpan, across));
}

/** The shown cell after or before this one, row after row. */
export function following(table: TableBox, cell: TableCell, step: 1 | -1): TableCell | undefined {
  const order = [...table.cells].sort((a, b) => a.row - b.row || a.col - b.col);
  return order[order.indexOf(cell) + step];
}

/** Where the lines of a table lie from its top left corner, in EMU. */
export interface Grid { xs: number[]; ys: number[] }

const lines = (sizes: readonly number[]) => sizes.reduce((found, size) => [...found, found[found.length - 1] + size], [0]);

/** `heights` as drawn: a row is at least its size and grows with its text. */
export const gridOf = (table: TableBox, heights?: readonly number[]): Grid => ({
  xs: lines(table.cols.map((col) => col.size)),
  ys: lines(heights ?? table.rows.map((row) => row.size)),
});

export function slotAt({ xs, ys }: Grid, [x, y]: readonly [number, number]): [row: number, col: number] | null {
  const along = (at: readonly number[], value: number) => (value < 0 ? -1 : at.findIndex((end, i) => i > 0 && value <= end) - 1);
  const [row, col] = [along(ys, y), along(xs, x)];
  return row < 0 || col < 0 ? null : [row, col];
}

export type Scope = 'all' | 'outer' | 'inner' | 'none';

/** Each side with the step to what lies past it. */
const SIDES = [['borderTop', -1, 0], ['borderRight', 0, 1], ['borderBottom', 1, 0], ['borderLeft', 0, -1]] as const;

/**
 * The sides to set for a border of `scope` over the area. A line between two cells is drawn from
 * both, so the side that faces it from outside the area is set too.
 */
export function borderParts(table: TableBox, rect: Rect, scope: Scope, line: LineValue): [CellArea, CellFormat][] {
  const inside = (row: number, col: number) => row >= rect.r1 && row <= rect.r2 && col >= rect.c1 && col <= rect.c2;
  const wanted = (a: boolean, b: boolean) => (scope === 'inner' ? a && b : scope === 'outer' ? a !== b : a || b);
  const value: LineValue = scope === 'none' ? { type: 'none' } : line;
  return table.cells.flatMap((cell): [CellArea, CellFormat][] => {
    const { row, col, rowSpan, colSpan } = cell;
    const found = SIDES.filter(([, down, across]) => {
      // The places along this side, and the ones past it.
      const rows = down ? [down < 0 ? row : row + rowSpan - 1] : Array.from({ length: rowSpan }, (_, i) => row + i);
      const cols = across ? [across < 0 ? col : col + colSpan - 1] : Array.from({ length: colSpan }, (_, i) => col + i);
      return rows.some((r) => cols.some((c) => wanted(inside(r, c), inside(r + down, c + across))));
    });
    if (found.length === 0) return [];
    const spot = spotAt(table, row, col);
    return [[{ from: spot, to: spot }, Object.fromEntries(found.map(([side]) => [side, value]))]];
  });
}
