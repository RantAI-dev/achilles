/**
 * Which edges a choice of borders sets, as writes of the model. A line between two cells is one
 * line, so a side that is set or taken at the rim is taken from the cell beyond it too. A merged
 * cell is drawn from its first cell, which therefore carries the sides of the whole merge.
 */
import { overlaps } from '../../model/mergeBoxes';
import type { Area, BorderEdge, BorderSide, SheetStyle, StyleChange } from '../../model/types';

export type BorderChoice = 'all' | 'inner' | 'horizontal' | 'vertical' | 'outer' | 'top' | 'bottom' | 'left' | 'right' | 'none';

export interface BorderedSheet {
  rowCount: number;
  colCount: number;
  merges: readonly Area[];
  rowHidden(row: number): boolean;
  colHidden(col: number): boolean;
  /** The edges a cell has now. */
  border(row: number, col: number): SheetStyle['border'];
}

export interface StyleWrite {
  area: Area;
  change: StyleChange;
}

/** A side of the area's rim, or the lines inside it: `across` between rows, `upright` between columns. */
type Line = BorderSide | 'across' | 'upright';

const SIDES: BorderSide[] = ['top', 'right', 'bottom', 'left'];
const EVERY: Line[] = [...SIDES, 'across', 'upright'];
const FACING: Record<BorderSide, BorderSide> = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' };
const LINES: Record<BorderChoice, Line[]> = {
  all: EVERY,
  inner: ['across', 'upright'],
  horizontal: ['across'],
  vertical: ['upright'],
  outer: SIDES,
  top: ['top'],
  bottom: ['bottom'],
  left: ['left'],
  right: ['right'],
  none: EVERY,
};

const cell = (row: number, col: number): Area => ({ top: row, left: col, bottom: row, right: col });

/** The cells of the area along one of its sides. */
function strip(area: Area, side: BorderSide): Area {
  if (side === 'top' || side === 'bottom') return { ...area, top: area[side], bottom: area[side] };
  return { ...area, left: area[side], right: area[side] };
}

/** The cells on the other side of a rim: up to the next one that is in view. */
function beyond(sheet: BorderedSheet, area: Area, side: BorderSide): Area | null {
  const flat = side === 'top' || side === 'bottom';
  const step = side === 'top' || side === 'left' ? -1 : 1;
  const count = flat ? sheet.rowCount : sheet.colCount;
  const hidden = (line: number) => (flat ? sheet.rowHidden(line) : sheet.colHidden(line));
  const near = area[side] + step;
  if (near < 1 || near > count) return null;
  let far = near;
  while (far + step >= 1 && far + step <= count && hidden(far)) far += step;
  const [first, last] = step < 0 ? [far, near] : [near, far];
  return flat ? { ...area, top: first, bottom: last } : { ...area, left: first, right: last };
}

export function borderWrites(sheet: BorderedSheet, area: Area, choice: BorderChoice, pen: BorderEdge): StyleWrite[] {
  const lines = new Set(LINES[choice]);
  const edge = choice === 'none' ? null : pen;
  const writes: StyleWrite[] = [];
  const write = (at: Area, ...sides: BorderSide[]) => {
    writes.push({ area: at, change: { border: Object.fromEntries(sides.map((side) => [side, edge])) } });
  };

  if (choice === 'none') writes.push({ area, change: { border: null } });
  else if (choice === 'all') write(area, ...SIDES);
  else inside();

  function inside(): void {
    const wholeRows = area.left === 1 && area.right === sheet.colCount;
    const wholeCols = area.top === 1 && area.bottom === sheet.rowCount;
    const across = lines.has('across') && area.top < area.bottom;
    const upright = lines.has('upright') && area.left < area.right;
    // Lines that cross whole rows or columns go on the lines themselves, not on each cell: every
    // side between them is set, and the sheet's own rim is put back after.
    const downRows = upright && wholeRows && (!wholeCols || across);
    const overCols = across && wholeCols && (!wholeRows || upright);
    const through: BorderSide[] = [...(downRows ? (['left', 'right'] as const) : []), ...(overCols ? (['top', 'bottom'] as const) : [])];
    if (through.length > 0) {
      write(area, ...through);
      for (const side of through) if (!lines.has(side)) putBack(side);
    }
    for (const side of SIDES) if (lines.has(side)) write(strip(area, side), side);
    if (across && !overCols) {
      write({ ...area, bottom: area.bottom - 1 }, 'bottom');
      write({ ...area, top: area.top + 1 }, 'top');
    }
    if (upright && !downRows) {
      write({ ...area, right: area.right - 1 }, 'right');
      write({ ...area, left: area.left + 1 }, 'left');
    }
  }

  function putBack(side: BorderSide): void {
    const rim = strip(area, side);
    writes.push({ area: rim, change: { border: { [side]: null } } });
    for (let row = rim.top; row <= rim.bottom; row += 1) {
      for (let col = rim.left; col <= rim.right; col += 1) {
        const had = sheet.border(row, col)?.[side];
        if (had) writes.push({ area: cell(row, col), change: { border: { [side]: had } } });
      }
    }
  }

  for (const side of SIDES) {
    const outside = lines.has(side) ? beyond(sheet, area, side) : null;
    if (!outside) continue;
    const facing = FACING[side];
    writes.push({ area: outside, change: { border: { [facing]: null } } });
    for (const merge of sheet.merges) {
      if (!overlaps(merge, outside) || overlaps(merge, area) || !sheet.border(merge.top, merge.left)?.[facing]) continue;
      writes.push({ area: cell(merge.top, merge.left), change: { border: { [facing]: null } } });
    }
  }

  // What the writes above gave a merge's first cell is what that cell alone would get.
  const wanted = (box: Area, side: BorderSide) =>
    lines.has(box[side] === area[side] ? side : side === 'top' || side === 'bottom' ? 'across' : 'upright');
  for (const merge of sheet.merges) {
    if (!overlaps(merge, area)) continue;
    const first = cell(merge.top, merge.left);
    const border: Partial<Record<BorderSide, BorderEdge | null>> = {};
    for (const side of SIDES) {
      const want = wanted(merge, side);
      if (want !== wanted(first, side)) border[side] = want ? edge : (sheet.border(first.top, first.left)?.[side] ?? null);
    }
    if (Object.keys(border).length > 0) writes.push({ area: first, change: { border } });
  }
  return writes;
}
