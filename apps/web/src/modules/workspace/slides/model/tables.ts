// Rules R7 and R8: the live rows and columns of a table and what stands at each crossing.
import type { CellEntry, Side, Track } from './raw';

export interface TableSlot {
  /** 0-based places among the live lines. */
  row: number; col: number; rowSpan: number; colSpan: number;
  fill: CellEntry['fill']; vAlign: CellEntry['vAlign']; inset: CellEntry['inset']; borders: CellEntry['borders'];
  /** The cells of this crossing, in key order. */
  bodies: CellEntry[];
}

/** For each line, live or not, the place among the live ones of the nearest live line towards the start. */
export function places(lines: readonly Track[]): Map<string, { at: number; end: number }> {
  let live = -1;
  return new Map(lines.map((line, at) => [line.id, { at, end: line.deleted ? live : (live += 1) }]));
}

export function layoutTable(rows: readonly Track[], cols: readonly Track[], cells: readonly CellEntry[]) {
  const liveRows = rows.filter((line) => !line.deleted);
  const liveCols = cols.filter((line) => !line.deleted);
  const rowPlace = places(rows);
  const colPlace = places(cols);
  const crossings = new Map<string, CellEntry[]>();
  for (const cell of cells) {
    const at = `${cell.row}:${cell.col}`;
    const found = crossings.get(at);
    if (found) found.push(cell);
    else crossings.set(at, [cell]);
  }
  const covered = new Set<number>();
  const slots: TableSlot[] = [];
  liveRows.forEach((row, r) => {
    liveCols.forEach((col, c) => {
      const here = (crossings.get(`${row.id}:${col.id}`) ?? []).sort((a, b) => (a.key < b.key ? -1 : 1));
      if (covered.has(r * liveCols.length + c)) return;
      const first = <K extends 'fill' | 'vAlign' | 'inset' | 'spanTo'>(key: K) => here.find((cell) => cell[key] !== null)?.[key] ?? null;
      const border = (side: Side) => here.find((cell) => cell.borders[side] !== null)?.borders[side] ?? null;
      let [rowSpan, colSpan] = [1, 1];
      const spanTo = first('spanTo');
      const toRow = spanTo && rowPlace.get(spanTo[0]);
      const toCol = spanTo && colPlace.get(spanTo[1]);
      if (toRow && toCol && toRow.at >= (rowPlace.get(row.id) as { at: number }).at && toCol.at >= (colPlace.get(col.id) as { at: number }).at) {
        const area: number[] = [];
        for (let y = r; y <= toRow.end; y++) {
          for (let x = c; x <= toCol.end; x++) area.push(y * liveCols.length + x);
        }
        if (!area.some((at) => covered.has(at))) {
          area.forEach((at) => covered.add(at));
          [rowSpan, colSpan] = [toRow.end - r + 1, toCol.end - c + 1];
        }
      }
      slots.push({
        row: r, col: c, rowSpan, colSpan,
        fill: first('fill'), vAlign: first('vAlign'), inset: first('inset'),
        borders: { top: border('top'), right: border('right'), bottom: border('bottom'), left: border('left') },
        bodies: here,
      });
    });
  });
  return { rows: liveRows, cols: liveCols, cells: slots };
}
