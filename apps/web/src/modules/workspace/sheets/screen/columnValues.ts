/** The values of columns as formulas leave them, for what sorts and filters rows. */
import { isPlain, provisionalValue } from '../calc/provisional';
import type { CalcValue } from '../calc/types';
import { mergeAt } from '../grid/selection';
import type { Area } from '../grid/types';
import type { SheetView } from '../model/types';
import type { Controller } from './controller';

/**
 * Each column's values down the rows, null for an empty cell, or why they cannot be read yet.
 * `shown` asks for what the cells show: a number format is the calculation's to write, and a cell
 * under a merge shows nothing.
 */
export function columnValues(
  c: Controller,
  view: SheetView,
  rows: Area,
  cols: readonly number[],
  shown = false,
): (CalcValue | null)[][] | 'wait' | 'failed' {
  const { calc, model } = c.workbook!;
  const { status } = calc.getSnapshot();
  const locale = model.raw.locale;
  let calculated = false;
  let old = false;
  let unwritten = false;
  // An array formula writes into cells that hold nothing of their own, to the right of its cell.
  for (const [key, stored] of model.raw.sheets.get(view.id)!.cells) {
    if (typeof stored !== 'object') continue;
    const [rowId, colId] = key.split(':');
    const row = view.rowOf(rowId);
    const from = view.colOf(colId);
    if (row === null || row < rows.top || row > rows.bottom || from === null) continue;
    const to = view.colReach(stored.to.slice(stored.to.indexOf(':') + 1))?.through ?? from;
    calculated ||= cols.some((col) => col >= from && col <= to);
  }
  const columns = cols.map((col) => {
    const values: (CalcValue | null)[] = [];
    for (let row = rows.top; row <= rows.bottom; row += 1) {
      const merge = shown ? mergeAt(view.merges, row, col) : undefined;
      if (merge && (merge.top !== row || merge.left !== col)) {
        values.push(null);
        continue;
      }
      const stored = view.cellAt(row, col);
      const key = `${view.rowAt(row)}:${view.colAt(col)}`;
      if (stored !== undefined && isPlain(stored)) {
        const numFmt = shown ? view.styleAt(row, col)?.numFmt : undefined;
        const written = numFmt === undefined || calc.isStale(view.id, key) ? null : calc.valueOf(view.id, key);
        unwritten ||= numFmt !== undefined && written === null;
        values.push(written ?? provisionalValue(stored, locale));
        continue;
      }
      const value = calc.valueOf(view.id, key);
      if (stored !== undefined || value !== null) {
        calculated = true;
        old ||= calc.isStale(view.id, key);
      }
      values.push(value);
    }
    return values;
  });
  // Without a calculation a formatted cell reads as it was typed, which is what the grid shows.
  if (unwritten && status !== 'ready' && status !== 'failed') return 'wait';
  if (!calculated) return columns;
  if (status === 'failed') return 'failed';
  // A formula may be old without being marked: what it reads has changed.
  return status === 'ready' && !old ? columns : 'wait';
}
