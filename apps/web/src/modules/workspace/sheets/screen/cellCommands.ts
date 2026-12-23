/** What keys do to the selected cells. */
import { anchorOf, contains } from '../grid/selection';
import type { Area, GridShortcut } from '../grid/types';
import type { Controller } from './controller';

/** Empties the cells that hold something; their styles stay. */
export function clearContents(c: Controller, area: Area): void {
  const { model } = c.workbook!;
  const view = c.view();
  const cells: [number, number, null][] = [];
  for (const key of model.raw.sheets.get(view.id)!.cells.keys()) {
    const [rowId, colId] = key.split(':');
    const row = view.rowOf(rowId);
    const col = view.colOf(colId);
    // A cell under a merge is not part of the grid, so it is not the person's to clear.
    if (row === null || col === null || !contains(area, row, col) || view.cellAt(row, col) === undefined) continue;
    cells.push([row, col, null]);
  }
  if (cells.length > 0) c.run(() => model.actions.setCells(view.id, cells), 'cell');
}

/** On unless the active cell has it already. */
export function toggleStyle(c: Controller, name: GridShortcut): void {
  const view = c.view();
  const { active, area } = c.selection();
  const anchor = anchorOf(view.merges, active);
  const on = !view.styleAt(anchor.row, anchor.col)?.[name];
  c.run(() => c.workbook!.model.actions.setStyle(view.id, area, { [name]: on ? true : null }), 'cell');
}
