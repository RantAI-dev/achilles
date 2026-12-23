/** Where cells lie on screen: headers, then the frozen part, then the scrolled rest. */
import type { Axis } from './axisGeometry';
import type { Area, GridAxisName, Pos } from './types';

export const HEADER_HEIGHT = 24;
const rowHeaderWidth = (rows: number) => Math.max(40, String(rows).length * 8 + 16);

export interface ViewSpec {
  width: number;
  height: number;
  rows: Axis;
  cols: Axis;
  frozenRows: number;
  frozenCols: number;
  scrollX: number;
  scrollY: number;
}

export interface View extends ViewSpec {
  headerWidth: number;
  headerHeight: number;
  frozenWidth: number;
  frozenHeight: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function makeView(spec: ViewSpec): View {
  const frozenRows = Math.min(spec.frozenRows, spec.rows.count);
  const frozenCols = Math.min(spec.frozenCols, spec.cols.count);
  return {
    ...spec,
    frozenRows,
    frozenCols,
    headerWidth: rowHeaderWidth(spec.rows.count),
    headerHeight: HEADER_HEIGHT,
    frozenWidth: spec.cols.offsetOf(frozenCols + 1),
    frozenHeight: spec.rows.offsetOf(frozenRows + 1),
  };
}

/** One direction of a view. */
export function along(view: View, name: GridAxisName) {
  return name === 'row'
    ? { axis: view.rows, header: view.headerHeight, frozen: view.frozenRows, frozenSize: view.frozenHeight, scroll: view.scrollY, extent: view.height }
    : { axis: view.cols, header: view.headerWidth, frozen: view.frozenCols, frozenSize: view.frozenWidth, scroll: view.scrollX, extent: view.width };
}

/** The screen coordinate where a row or column starts. */
export function startOf(view: View, name: GridAxisName, index: number): number {
  const { axis, header, frozen, scroll } = along(view, name);
  return header + axis.offsetOf(index) - (index > frozen ? scroll : 0);
}

/** The visible indices in view: the frozen ones and the scrolled window. */
export function shown(view: View, name: GridAxisName): { frozen: number[]; scrolled: number[] } {
  const { axis, header, frozen, frozenSize, scroll, extent } = along(view, name);
  const pick = (from: number, to: number, after: number, upTo: number) => {
    const found: number[] = [];
    if (to <= from || axis.total === 0) return found;
    for (let index = axis.indexAt(from); axis.offsetOf(index) < to; ) {
      if (index > after && index <= upTo) found.push(index);
      const next = axis.next(index);
      if (next === index || next > upTo) break;
      index = next;
    }
    return found;
  };
  const room = extent - header;
  return {
    frozen: pick(0, Math.min(frozenSize, room), 0, frozen),
    scrolled: pick(frozenSize + scroll, scroll + room, frozen, axis.count),
  };
}

/** The visible span of indices `from` to `to`, or null when all of it is out of view. */
function span(view: View, name: GridAxisName, from: number, to: number): [number, number] | null {
  const { axis, header, frozen, frozenSize, extent } = along(view, name);
  const edge = header + frozenSize;
  const start = from <= frozen ? startOf(view, name, from) : Math.max(startOf(view, name, from), edge);
  const end = startOf(view, name, to) + axis.sizeOf(to);
  const low = Math.max(start, header);
  const high = Math.min(to <= frozen ? end : Math.max(end, edge), extent);
  return high > low ? [low, high] : null;
}

export function areaRect(view: View, area: Area): Rect | null {
  const x = span(view, 'col', area.left, area.right);
  const y = span(view, 'row', area.top, area.bottom);
  return x && y ? { x: x[0], y: y[0], width: x[1] - x[0], height: y[1] - y[0] } : null;
}

function reveal(view: View, name: GridAxisName, index: number): number {
  const { axis, header, frozen, frozenSize, scroll, extent } = along(view, name);
  if (index <= frozen) return scroll;
  const start = axis.offsetOf(index) - frozenSize;
  const window = Math.max(0, extent - header - frozenSize);
  if (start < scroll) return start;
  const end = start + axis.sizeOf(index);
  return end > scroll + window ? Math.min(start, end - window) : scroll;
}

export const revealOffsets = (view: View, pos: Pos): { scrollX: number; scrollY: number } => ({
  scrollX: reveal(view, 'col', pos.col),
  scrollY: reveal(view, 'row', pos.row),
});

/** The size of the scrolled window, which a page key moves by. */
export const pageSize = (view: View) => ({
  width: Math.max(0, view.width - view.headerWidth - view.frozenWidth),
  height: Math.max(0, view.height - view.headerHeight - view.frozenHeight),
});
