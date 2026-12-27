// Rule R10 of docs/sheets.md: where a stored filter stands on the live grid.
import type { AxisTree } from './axisTree';
import { same } from './entryList';
import type { StoredFilter } from './filterRule';
import type { FilterCondition, SheetFilter } from './filterTypes';

/** Null drops the filter. */
export function resolveFilter(stored: StoredFilter, rows: AxisTree, cols: AxisTree): SheetFilter | null {
  const top = rows.numberOf(stored.top);
  const bottom = stored.bottom === undefined ? rows.count : rows.reach(stored.bottom)?.through;
  if (top === null || bottom === undefined || bottom < top) return null;
  const first = cols.reach(stored.left);
  const last = cols.reach(stored.right);
  if (!first || !last) return null;
  // Rule R5: the earlier end in the axis moves forward and the later one back, however they are stored.
  const left = Math.min(first.before, last.before) + 1;
  const right = Math.max(first.through, last.through);
  if (left > right) return null;
  const conditions: [number, FilterCondition][] = [];
  for (const [id, condition] of Object.entries(stored.cols)) {
    const col = cols.numberOf(id);
    if (col !== null && col >= left && col <= right) conditions.push([col, condition]);
  }
  return { area: { top, left, bottom, right }, cols: new Map(conditions) };
}

export function sameFilter(a: SheetFilter | null, b: SheetFilter | null): boolean {
  if (!a || !b) return a === b;
  return same(a.area, b.area) && a.cols.size === b.cols.size && [...a.cols].every(([col, condition]) => same(condition, b.cols.get(col)));
}
