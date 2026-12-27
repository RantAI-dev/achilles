/** The fill handle: where it lies, when there is one, and what a drag of it takes in. */
import { fill, type Brush } from './paintCells';
import type { Area, FillDirection, GridAxisName, SheetGridProps } from './types';
import { cellAt } from './hitTest';
import { along, startOf, type View } from './viewport';

/** The side of the square that is drawn, and how far from its middle it is taken. */
const SIZE = 7;
const REACH = 5;

/** The area whose corner carries the handle, or null when there is none. */
export function handleArea({ fill: filling, readOnly, edit, selection }: SheetGridProps): Area | null {
  return filling && !readOnly && !edit && !selection.whole ? selection.area : null;
}

/** Where a line ends on screen, or null when that edge is out of view or under the frozen lines. */
function edge(view: View, name: GridAxisName, index: number): number | null {
  const { axis, header, frozen, frozenSize, extent } = along(view, name);
  const at = startOf(view, name, index) + axis.sizeOf(index);
  return at > header + (index > frozen ? frozenSize : 0) && at <= extent ? at : null;
}

function spotOf(view: View, area: Area): { x: number; y: number } | null {
  const x = edge(view, 'col', area.right);
  const y = edge(view, 'row', area.bottom);
  return x === null || y === null ? null : { x, y };
}

export function overHandle(view: View, area: Area, x: number, y: number): boolean {
  const spot = spotOf(view, area);
  return !!spot && Math.abs(x - spot.x) <= REACH && Math.abs(y - spot.y) <= REACH;
}

export function paintHandle(brush: Brush, area: Area): void {
  const spot = spotOf(brush.view, area);
  if (!spot) return;
  const half = (SIZE + 1) / 2;
  fill(brush, brush.theme.background, spot.x - half - 1, spot.y - half - 1, SIZE + 2, SIZE + 2);
  fill(brush, brush.theme.accent, spot.x - half, spot.y - half, SIZE, SIZE);
}

export interface FillTarget {
  direction: FillDirection;
  /** The last row or column to fill. */
  to: number;
}

/** How far the point lies outside lines `from` to `to`, in pixels. */
function outside(view: View, name: GridAxisName, from: number, to: number, point: number): number {
  const end = startOf(view, name, to) + along(view, name).axis.sizeOf(to);
  return Math.max(startOf(view, name, from) - point, point - end, 0);
}

/** One direction only, the one the point is further out in; null on the source and on its handle. */
export function fillTarget(view: View, source: Area, x: number, y: number): FillTarget | null {
  // While scrolling back from the scrolled part, the frozen part is not yet where the pointer is.
  const held = (name: GridAxisName, point: number, corner: number) => {
    const { header, frozen, frozenSize, scroll } = along(view, name);
    return corner > frozen && scroll > 0 ? Math.max(point, header + frozenSize) : point;
  };
  const pos = cellAt(view, held('col', x, source.right), held('row', y, source.bottom));
  const down = outside(view, 'row', source.top, source.bottom, y);
  const across = outside(view, 'col', source.left, source.right, x);
  const rows = down > REACH && (pos.row > source.bottom || pos.row < source.top);
  const cols = across > REACH && (pos.col > source.right || pos.col < source.left);
  if (rows && (!cols || down >= across)) return { direction: pos.row > source.bottom ? 'down' : 'up', to: pos.row };
  return cols ? { direction: pos.col > source.right ? 'right' : 'left', to: pos.col } : null;
}

/** The cells a drag to `target` would fill. */
export function filledArea(source: Area, { direction, to }: FillTarget): Area {
  if (direction === 'down') return { ...source, top: source.bottom + 1, bottom: to };
  if (direction === 'up') return { ...source, top: to, bottom: source.top - 1 };
  if (direction === 'right') return { ...source, left: source.right + 1, right: to };
  return { ...source, left: to, right: source.left - 1 };
}

const MODIFIERS = ['Shift', 'Control', 'Alt', 'Meta'];

/** While the handle is held the keys are the drag's: Escape calls it off, the rest does nothing. */
export function holdKeys(cancel: () => void): () => void {
  const take = (event: KeyboardEvent) => {
    if (MODIFIERS.includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') cancel();
  };
  window.addEventListener('keydown', take, true);
  return () => window.removeEventListener('keydown', take, true);
}
