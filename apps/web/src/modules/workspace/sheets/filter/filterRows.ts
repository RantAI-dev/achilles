/** The rows of a filter as its columns read now: which fail a condition, and what each held. */
import { isPlain } from '../calc/provisional';
import type { CalcValue, StoredCell } from '../calc/types';
import type { FilterCell, SheetFilter } from '../model/filterTypes';
import type { SheetView } from '../model/types';
import { columnValues } from '../screen/columnValues';
import type { Controller } from '../screen/controller';

export interface FilterRows {
  /** By row id. */
  failing: Set<string>;
  seen: Map<string, string>;
}

interface Row {
  id: string;
  held: string;
  empty: boolean;
}

/** The rows below the header that are read and counted: up to the last used one. */
export function filterSpan(view: SheetView, { area }: SheetFilter): { top: number; bottom: number } {
  return { top: area.top + 1, bottom: Math.min(area.bottom, view.usedArea()?.bottom ?? 0) };
}

function held(stored: StoredCell | undefined, value: CalcValue | null): unknown {
  // A typed cell is compared as stored: its shown text may still change as the calculation arrives.
  if (stored !== undefined && isPlain(stored)) return stored;
  return value ? [value.text, value.value] : null;
}

/** The conditioned columns, read, with what each row holds in them. */
function read(c: Controller, view: SheetView, filter: SheetFilter): { rows: Row[]; columns: (CalcValue | null)[][] } | 'wait' | 'failed' {
  const span = filterSpan(view, filter);
  const cols = [...filter.cols.keys()];
  if (span.bottom < span.top) return { rows: [], columns: cols.map(() => []) };
  const columns = columnValues(c, view, { ...span, left: filter.area.left, right: filter.area.right }, cols, true);
  if (typeof columns === 'string') return columns;
  const rows = columns[0].map((_, index): Row => {
    const row = span.top + index;
    const cells = cols.map((col, at) => [held(view.cellAt(row, col), columns[at][index]), view.styleAt(row, col) ?? null]);
    return { id: view.rowAt(row)!, held: JSON.stringify(cells), empty: cells.every(([content]) => content === null) };
  });
  return { rows, columns };
}

export const cellOf = (value: CalcValue | null): FilterCell => [value?.text ?? '', typeof value?.value === 'number' ? value.value : null];

export function filterRows(c: Controller, view: SheetView, filter: SheetFilter): FilterRows | 'wait' | 'failed' {
  const found = read(c, view, filter);
  if (typeof found === 'string') return found;
  const failing = new Set<string>();
  let blankFails = false;
  let at = 0;
  for (const condition of filter.cols.values()) {
    const cells = found.columns[at++].map(cellOf);
    // The last one stands for every row of the filter below the used ones: all of those are blank.
    const passes = c.text.filterCells(condition, [...cells, ['', null]]);
    if (!passes) return 'wait';
    passes.forEach((passed, index) => passed || (index < found.rows.length && failing.add(found.rows[index].id)));
    blankFails ||= !passes[cells.length];
  }
  if (blankFails) {
    const { top, bottom } = filterSpan(view, filter);
    for (let row = Math.max(top, bottom + 1); row <= filter.area.bottom; row += 1) failing.add(view.rowAt(row)!);
  }
  return { failing, seen: new Map(found.rows.map((row) => [row.id, row.held])) };
}

/** Whether a row holds something else than when the filter was worked out. An empty new one does not count. */
export function changedSince(c: Controller, view: SheetView, filter: SheetFilter, seen: ReadonlyMap<string, string>): boolean | 'wait' {
  const found = read(c, view, filter);
  if (typeof found === 'string') return found === 'wait' ? 'wait' : true;
  return found.rows.some(({ id, held: now, empty }) => (seen.has(id) ? seen.get(id) !== now : !empty));
}
