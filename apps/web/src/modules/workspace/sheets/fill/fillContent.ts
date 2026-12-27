/** The stored content a filled cell takes over from its source cell, and the arrays in the way. */
import { shiftFormula } from '../model/shiftTokens';
import type { Area, SheetModel, SheetView, StoredCell } from '../model/types';

interface Place {
  row: number;
  col: number;
}

/** A formula as a copy from `from` to `to` writes it; anything else as it stands. */
export function copiedContent(model: SheetModel, view: SheetView, stored: StoredCell | undefined, from: Place, to: Place): StoredCell | null {
  if (stored === undefined) return null;
  const sheet = view.id;
  const moved = (formula: string) => shiftFormula(formula, { sheet, ...from }, { sheet, ...to }, model);
  // An array formula that gets this far covers its own cell only.
  if (typeof stored === 'object') return { f: moved(stored.f), to: `${view.rowAt(to.row)}:${view.colAt(to.col)}` };
  return typeof stored === 'string' && stored.startsWith('=') ? moved(stored) : stored;
}

const overlaps = (a: Area, b: Area): boolean => a.top <= b.bottom && b.top <= a.bottom && a.left <= b.right && b.left <= a.right;
const within = (a: Area, b: Area): boolean => a.top >= b.top && a.left >= b.left && a.bottom <= b.bottom && a.right <= b.right;

/** Whether an array formula of more than one cell is in the source, or only partly in the target. */
export function cutsArray(model: SheetModel, view: SheetView, source: Area, target: Area): boolean {
  for (const [key, value] of model.raw.sheets.get(view.id)!.cells) {
    if (typeof value !== 'object') continue;
    const [rowId, colId] = key.split(':');
    const top = view.rowOf(rowId);
    const left = view.colOf(colId);
    if (top === null || left === null) continue;
    const [lastRow, lastCol] = value.to.split(':');
    const bottom = Math.max(view.rowReach(lastRow)?.through ?? top, top);
    const right = Math.max(view.colReach(lastCol)?.through ?? left, left);
    if (top === bottom && left === right) continue;
    const array = { top, left, bottom, right };
    if (overlaps(array, source) || (overlaps(array, target) && !within(array, target))) return true;
  }
  return false;
}
