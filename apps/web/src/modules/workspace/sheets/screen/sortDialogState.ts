/** The range a sort dialog is open for, by the ids of its corners, and how the menu opens it. */
import { belowHeader } from '../filter/hiddenSelection';
import type { Area } from '../grid/types';
import type { SheetView } from '../model/types';
import type { Controller } from './controller';

export interface SortRange {
  top: string;
  left: string;
  bottom: string;
  right: string;
}

/** The screen that shows the dialog of each editor. */
export const sortDialogs = new WeakMap<Controller, (range: SortRange) => void>();

/** Opens the dialog for the selection. Whole rows or columns end where their content does. */
export function openSortDialog(c: Controller): void {
  const view = c.view();
  const { area, whole } = c.selection();
  const used = view.usedArea();
  const clip = (end: number, from: number, last: number) => Math.max(from, Math.min(end, last));
  const bottom = whole === 'cols' || whole === 'all' ? clip(area.bottom, area.top, used?.bottom ?? area.top) : area.bottom;
  const right = whole === 'rows' || whole === 'all' ? clip(area.right, area.left, used?.right ?? area.left) : area.right;
  sortDialogs.get(c)?.({ top: view.rowAt(belowHeader(view, area.top))!, left: view.colAt(area.left)!, bottom: view.rowAt(bottom)!, right: view.colAt(right)! });
}

/** Where the range is now, or null when nothing of it is left. */
export function rangeArea(view: SheetView, range: SortRange): Area | null {
  const top = (view.rowReach(range.top)?.before ?? view.rowCount) + 1;
  const left = (view.colReach(range.left)?.before ?? view.colCount) + 1;
  const bottom = view.rowReach(range.bottom)?.through ?? 0;
  const right = view.colReach(range.right)?.through ?? 0;
  return bottom < top || right < left ? null : { top, left, bottom, right };
}
