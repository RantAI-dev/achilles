/** What lies under a point of the view. */
import type { GridAxisName, Pos } from './types';
import { along, startOf, type View } from './viewport';

/** Half the width of a resize handle. */
const RESIZE_REACH = 4;

export type Hit =
  | { target: 'corner' }
  | { target: 'col'; col: number; resize?: number }
  | { target: 'row'; row: number; resize?: number }
  | { target: 'cell'; row: number; col: number };

function indexUnder(view: View, name: GridAxisName, point: number): number {
  const { axis, header, frozenSize, scroll } = along(view, name);
  const local = point - header;
  return axis.indexAt(local < frozenSize ? local : local + scroll);
}

/** The nearest cell, also for a point over a header or outside the view. */
export function cellAt(view: View, x: number, y: number): Pos {
  const inside = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high - 1));
  return {
    row: indexUnder(view, 'row', inside(y, view.headerHeight, view.height)),
    col: indexUnder(view, 'col', inside(x, view.headerWidth, view.width)),
  };
}

/** The index whose far edge is under the point. */
function handleAt(view: View, name: GridAxisName, index: number, point: number): number | undefined {
  const { axis } = along(view, name);
  const start = startOf(view, name, index);
  if (Math.abs(point - start - axis.sizeOf(index)) <= RESIZE_REACH) return index;
  const before = axis.prev(index);
  return before !== index && point - start <= RESIZE_REACH && point >= start - RESIZE_REACH ? before : undefined;
}

export function hitTest(view: View, x: number, y: number): Hit {
  const inCols = x >= view.headerWidth;
  const inRows = y >= view.headerHeight;
  if (!inCols && !inRows) return { target: 'corner' };
  if (inCols && inRows) return { target: 'cell', ...cellAt(view, x, y) };
  if (inCols) {
    const col = indexUnder(view, 'col', x);
    const resize = handleAt(view, 'col', col, x);
    return resize ? { target: 'col', col, resize } : { target: 'col', col };
  }
  const row = indexUnder(view, 'row', y);
  const resize = handleAt(view, 'row', row, y);
  return resize ? { target: 'row', row, resize } : { target: 'row', row };
}
