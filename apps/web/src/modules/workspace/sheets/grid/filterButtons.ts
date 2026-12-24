/** The buttons of a filter's header cells: where they lie, what a point is over, and how they look. */
import { boxOf, fill, type Brush, type Pane } from './paintCells';
import type { GridFilter, PaintContext } from './types';
import { along, shown, startOf, type Rect, type View } from './viewport';

/** The least a button can be pressed on. */
export const FILTER_TARGET = 20;
/** The side of the square that is painted. */
const SIZE = 16;
/** What the text of a header cell leaves free for its button. */
export const FILTER_INSET = SIZE + 2;

export const hasFilterButton = (filter: GridFilter, row: number, col: number): boolean =>
  row === filter.row && col >= filter.left && col <= filter.right;

/** Where the target lies along one direction, cut to what shows: the frozen lines lie over the scrolled ones. */
function span(view: View, name: 'row' | 'col', index: number, startIn: (start: number, line: number) => number): [number, number] | null {
  const { axis, header, frozen, frozenSize, extent } = along(view, name);
  const line = axis.sizeOf(index);
  if (line === 0) return null;
  const start = startIn(startOf(view, name, index), line);
  const low = Math.max(start, index > frozen ? header + frozenSize : header);
  const high = Math.min(start + FILTER_TARGET, extent);
  return high > low ? [low, high] : null;
}

/** What can be pressed of the button of a cell, or null while none of it is in view. */
export function filterButtonBox(view: View, row: number, col: number): Rect | null {
  // At the right end of the cell, and over its middle also when the cell is lower than the target.
  const x = span(view, 'col', col, (start, width) => start + width - FILTER_TARGET);
  const y = span(view, 'row', row, (start, height) => start + (height - FILTER_TARGET) / 2);
  return x && y ? { x: x[0], y: y[0], width: x[1] - x[0], height: y[1] - y[0] } : null;
}

/** The column whose button is under the point. */
export function filterButtonAt(view: View, filter: GridFilter, x: number, y: number): number | null {
  const { frozen, scrolled } = shown(view, 'col');
  // From the right: a narrow column's button reaches over its left neighbour.
  for (const col of [...frozen, ...scrolled].reverse()) {
    if (!hasFilterButton(filter, filter.row, col)) continue;
    const box = filterButtonBox(view, filter.row, col);
    if (box && x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height) return col;
  }
  return null;
}

/** Lucide's funnel on its grid of 24, without the rounded corners. */
const FUNNEL: [number, number][] = [
  [3, 3],
  [21, 3],
  [14, 12],
  [14, 21],
  [10, 19],
  [10, 12],
];

function funnel(ctx: PaintContext, x: number, y: number, size: number): void {
  ctx.beginPath();
  FUNNEL.forEach(([across, down], i) => {
    const point = [x + (across * size) / 24, y + (down * size) / 24] as const;
    if (i === 0) ctx.moveTo(...point);
    else ctx.lineTo(...point);
  });
  ctx.closePath();
}

export function paintFilterButtons(brush: Brush, pane: Pane, filter: GridFilter): void {
  const { ctx, theme, hair, snap } = brush;
  if (!pane.rows.includes(filter.row)) return;
  for (const col of pane.cols) {
    if (!hasFilterButton(filter, filter.row, col)) continue;
    const box = boxOf(brush, pane, { top: filter.row, bottom: filter.row, left: col, right: col });
    // Inside the grid lines of the cell.
    const width = Math.min(SIZE, box.width - hair);
    const height = Math.min(SIZE, box.height - hair);
    if (width <= 0 || height <= 0) continue;
    const x = box.x + box.width - hair - width;
    const y = box.y + (box.height - height) / 2;
    fill(brush, brush.read(filter.row, col)?.style?.fill ?? theme.background, x, y, width, height);
    const filtered = filter.active.has(col);
    const side = Math.max(0, Math.min(width, height) - 2);
    funnel(ctx, snap(x + (width - side) / 2), snap(y + (height - side) / 2), side);
    ctx.lineWidth = 1.25;
    if (filtered) {
      ctx.fillStyle = theme.accent;
      ctx.fill();
    }
    ctx.strokeStyle = filtered ? theme.accent : theme.headerText;
    ctx.stroke();
  }
}
