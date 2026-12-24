/** What the grid reads of one sheet: the document's cells under the values of the calculation. */
import { isPlain, provisionalValue } from '../calc/provisional';
import type { CalcClient, CalcValue } from '../calc/types';
import type { GridCell, GridSource } from '../grid/types';
import type { SheetModel } from '../model/types';

export const DEFAULT_ROW_HEIGHT = 21;
export const DEFAULT_COL_WIDTH = 100;

export type SheetSource = GridSource & { notify(change: 'cells' | 'layout'): void };

export function kindOfValue(value: CalcValue['value']): GridCell['kind'] {
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'bool';
  return typeof value === 'string' ? 'text' : 'error';
}

/**
 * `formulaText` is what a formula cell shows while nothing can calculate it, `filtered` the rows a
 * filter leaves out.
 */
export function createSheetSource(
  model: SheetModel,
  calc: CalcClient,
  sheetId: string,
  formulaText: (stored: string) => string = (stored) => stored,
  filtered: (rowId: string) => boolean = () => false,
): SheetSource {
  // The view goes on reading what is left of a sheet that is deleted while the grid still shows it.
  const view = model.view(sheetId);
  let sheet = model.raw.sheets.get(sheetId);
  const raw = () => (sheet = model.raw.sheets.get(sheetId) ?? sheet);
  const listeners = new Set<(change: 'cells' | 'layout') => void>();

  return {
    get rowCount() {
      return view.rowCount;
    },
    get colCount() {
      return view.colCount;
    },
    get frozenRows() {
      return raw()?.frozenRows ?? 0;
    },
    get frozenCols() {
      return raw()?.frozenCols ?? 0;
    },
    rowSize: (row) => (view.rowHidden(row) || filtered(view.rowAt(row) ?? '') ? 0 : (view.rowSize(row) ?? DEFAULT_ROW_HEIGHT)),
    colSize: (col) => (view.colHidden(col) ? 0 : (view.colSize(col) ?? DEFAULT_COL_WIDTH)),
    cell(row, col) {
      const rowId = view.rowAt(row);
      const colId = view.colAt(col);
      if (rowId === undefined || colId === undefined) return null;
      const key = `${rowId}:${colId}`;
      const stored = view.cellAt(row, col);
      const style = view.styleAt(row, col) ?? null;
      const value = calc.valueOf(sheetId, key);
      const failed = calc.getSnapshot().status === 'failed';
      const plain = stored !== undefined && isPlain(stored);
      let cell: GridCell | null = null;
      if (value) cell = { text: value.text, kind: kindOfValue(value.value), style };
      else if (stored !== undefined && isPlain(stored)) {
        const shown = provisionalValue(stored, model.raw.locale);
        cell = { text: shown.text, kind: kindOfValue(shown.value), style };
      } else if (stored !== undefined) {
        if (!failed) return { text: '', kind: 'text', style, pending: true };
        return { text: formulaText(typeof stored === 'object' ? stored.f : (stored as string)), kind: 'text', style };
      }
      if (!cell) return style ? { text: '', kind: 'text', style } : null;
      // What a person typed is what it is, whether or not anything can calculate.
      if (calc.isStale(sheetId, key) && !(failed && plain)) cell.pending = true;
      return cell;
    },
    get merges() {
      return view.merges;
    },
    subscribe(run) {
      listeners.add(run);
      return () => {
        listeners.delete(run);
      };
    },
    lastUsed() {
      const used = view.usedArea();
      return used ? { row: used.bottom, col: used.right } : { row: 1, col: 1 };
    },
    notify(change) {
      for (const run of listeners) run(change);
    },
  };
}
