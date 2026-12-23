import { MAX_CELLS, MAX_COLS, MAX_MERGES, MAX_ROWS } from './limits';
import type { Area, ClipCell, ClipTable } from './types';

/** What bounds a paste: the sheet as it is, and the caps of docs/sheets.md unless given. */
export interface PasteLimits {
  rows: number;
  cols: number;
  merges: readonly Area[];
  maxRows?: number;
  maxCols?: number;
  maxCells?: number;
  maxMerges?: number;
}

export interface PastedCell {
  row: number;
  col: number;
  /** Where in the table it comes from, which a repeated table says more than once. */
  tableRow: number;
  tableCol: number;
  /** `undefined` clears the place. */
  cell: ClipCell | undefined;
}

export type PastePlan =
  | { ok: false; reason: 'rows' | 'columns' | 'cells' | 'merges' }
  | {
      ok: true;
      area: Area;
      /** To add at the end of the sheet before writing. */
      missingRows: number;
      missingCols: number;
      addMerges: Area[];
      removeMerges: Area[];
      /** Row by row, made as they are asked for. */
      cells(): Generator<PastedCell>;
    };

const overlap = (a: Area, b: Area) => a.top <= b.bottom && b.top <= a.bottom && a.left <= b.right && b.left <= a.right;
const same = (a: Area, b: Area) => a.top === b.top && a.left === b.left && a.bottom === b.bottom && a.right === b.right;

function* cellsOf(table: ClipTable, { top, left }: Area, height: number, width: number): Generator<PastedCell> {
  for (let down = 0; down < height; down += 1) {
    for (let across = 0; across < width; across += 1) {
      const tableRow = (down % table.rows) + 1;
      const tableCol = (across % table.cols) + 1;
      yield { row: top + down, col: left + across, tableRow, tableCol, cell: table.cells.get(`${tableRow}:${tableCol}`) };
    }
  }
}

export function planPaste(table: ClipTable, target: Area, limits: PasteLimits): PastePlan {
  const { rows, cols, merges } = limits;
  const { maxRows = MAX_ROWS, maxCols = MAX_COLS, maxCells = MAX_CELLS, maxMerges = MAX_MERGES } = limits;
  // One value into a merged cell goes to its first cell, and the merge stays.
  if (table.rows === 1 && table.cols === 1 && merges.some((merge) => same(merge, target))) {
    return {
      ok: true, area: target, missingRows: 0, missingCols: 0, addMerges: [], removeMerges: [],
      cells: () => cellsOf(table, target, 1, 1),
    };
  }
  const targetHeight = target.bottom - target.top + 1;
  const targetWidth = target.right - target.left + 1;
  const repeats = targetHeight % table.rows === 0 && targetWidth % table.cols === 0;
  const height = repeats ? targetHeight : table.rows;
  const width = repeats ? targetWidth : table.cols;
  const area = { top: target.top, left: target.left, bottom: target.top + height - 1, right: target.left + width - 1 };
  if (area.bottom > maxRows) return { ok: false, reason: 'rows' };
  if (area.right > maxCols) return { ok: false, reason: 'columns' };
  if (height * width > maxCells) return { ok: false, reason: 'cells' };

  const removeMerges = merges.filter((merge) => overlap(merge, area));
  const made = (height / table.rows) * (width / table.cols) * table.merges.length;
  if (made > 0 && merges.length - removeMerges.length + made > maxMerges) return { ok: false, reason: 'merges' };
  const addMerges: Area[] = [];
  if (made > 0) {
    for (let down = 0; down < height; down += table.rows) {
      for (let across = 0; across < width; across += table.cols) {
        for (const merge of table.merges) {
          addMerges.push({
            top: area.top + down + merge.top - 1, left: area.left + across + merge.left - 1,
            bottom: area.top + down + merge.bottom - 1, right: area.left + across + merge.right - 1,
          });
        }
      }
    }
  }
  return {
    ok: true, area, addMerges, removeMerges,
    missingRows: Math.max(0, area.bottom - rows),
    missingCols: Math.max(0, area.right - cols),
    cells: () => cellsOf(table, area, height, width),
  };
}
