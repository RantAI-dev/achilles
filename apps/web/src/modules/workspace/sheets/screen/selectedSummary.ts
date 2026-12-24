/** Sum and the like of the selected cells. */
import { isPlain, provisionalValue } from '../calc/provisional';
import { summarize, type Summary } from '../calc/summary';
import type { CalcClient, CalcValue } from '../calc/types';
import { contains } from '../grid/selection';
import type { Area } from '../grid/types';
import type { SheetModel } from '../model/types';

/** Up to this many cells each place is asked, which also finds what an array formula spills. */
const ASKED = 20_000;

/** `leftOut` names the rows that a filter hides: they are not counted. */
export function selectedSummary(
  model: SheetModel,
  calc: CalcClient,
  sheetId: string,
  area: Area,
  leftOut: (row: number) => boolean = () => false,
): Summary {
  const view = model.view(sheetId);
  const value = (row: number, col: number, key: string): CalcValue | null => {
    const calculated = calc.valueOf(sheetId, key);
    if (calculated) return calculated;
    const stored = view.cellAt(row, col);
    return stored !== undefined && isPlain(stored) ? provisionalValue(stored, model.raw.locale) : null;
  };
  function* values() {
    if ((area.bottom - area.top + 1) * (area.right - area.left + 1) <= ASKED) {
      for (let row = area.top; row <= area.bottom; row += 1) {
        if (leftOut(row)) continue;
        for (let col = area.left; col <= area.right; col += 1) yield value(row, col, `${view.rowAt(row)}:${view.colAt(col)}`);
      }
      return;
    }
    // A large selection is mostly empty: only the stored cells are looked at.
    for (const key of model.raw.sheets.get(sheetId)!.cells.keys()) {
      const [rowId, colId] = key.split(':');
      const row = view.rowOf(rowId);
      const col = view.colOf(colId);
      if (row !== null && col !== null && contains(area, row, col) && !leftOut(row)) yield value(row, col, key);
    }
  }
  return summarize(values());
}
