/**
 * The rows and columns of a paste by id: what is written goes where it was meant to, also when others
 * insert or delete lines while it runs.
 */
import type { Area, SheetView } from '../model/types';

/** By position inside the pasted area, which begins at 0. */
export interface AreaIds {
  rows: string[];
  cols: string[];
}

export const idsOf = (view: SheetView, { top, left, bottom, right }: Area): AreaIds => ({
  rows: Array.from({ length: Math.max(0, Math.min(bottom, view.rowCount) - top + 1) }, (_, i) => view.rowAt(top + i) as string),
  cols: Array.from({ length: Math.max(0, Math.min(right, view.colCount) - left + 1) }, (_, i) => view.colAt(left + i) as string),
});

/** The positions of `ids[from..to]` that are still there, as runs of neighbours. */
export function runs(ids: readonly string[], from: number, to: number, numberOf: (id: string) => number | null): [number, number][] {
  const found: [number, number][] = [];
  for (let i = from; i <= to; i += 1) {
    const at = numberOf(ids[i]);
    if (at === null) continue;
    const last = found[found.length - 1];
    if (last && last[1] === at - 1) last[1] = at;
    else found.push([at, at]);
  }
  return found;
}

/** The rectangles of the sheet that a rectangle of the pasted area is now. */
export function areasNow(view: SheetView, ids: AreaIds, { top, left, bottom, right }: Area): Area[] {
  const cols = runs(ids.cols, left, right, (id) => view.colOf(id));
  return runs(ids.rows, top, bottom, (id) => view.rowOf(id)).flatMap(([first, last]) =>
    cols.map(([from, to]) => ({ top: first, left: from, bottom: last, right: to })),
  );
}

/** From the first line that is still there to the last, with what others put between them. */
export function boundsNow(view: SheetView, ids: AreaIds): Area | null {
  const rows = ids.rows.map((id) => view.rowOf(id)).filter((at) => at !== null);
  const cols = ids.cols.map((id) => view.colOf(id)).filter((at) => at !== null);
  if (!rows.length || !cols.length) return null;
  return { top: rows[0], left: cols[0], bottom: rows[rows.length - 1], right: cols[cols.length - 1] };
}
