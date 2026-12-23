import type { Stroke, TableCell } from '../deck';

export interface Edge {
  /** Along a row line; otherwise along a column line. */
  across: boolean;
  /** The grid line it lies on, from 0. */
  line: number;
  /** The column it spans when `across`, else the row. */
  at: number;
  stroke: Extract<Stroke, { type: 'solid' }>;
}

export function tableEdges(cells: readonly TableCell[]): Edge[] {
  const edges = new Map<string, Edge>();
  const set = (across: boolean, line: number, from: number, count: number, stroke: Stroke) => {
    if (stroke.type === 'none') return;
    for (let at = from; at < from + count; at += 1) edges.set(`${across} ${line} ${at}`, { across, line, at, stroke });
  };
  // Every right and bottom first, so that where two cells meet the later one's left or top lands on it.
  for (const { row, col, rowSpan, colSpan, borders } of cells) {
    set(true, row + rowSpan, col, colSpan, borders.bottom);
    set(false, col + colSpan, row, rowSpan, borders.right);
  }
  for (const { row, col, rowSpan, colSpan, borders } of cells) {
    set(true, row, col, colSpan, borders.top);
    set(false, col, row, rowSpan, borders.left);
  }
  return [...edges.values()];
}
