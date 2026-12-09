/** Where each widget sits on Home's 12-column grid. Positions are free: an empty spot stays empty.
 *  Widgets never overlap; one that would is pushed down below the widget in its way. Rows are 4 px,
 *  and a widget's height (in rows) is measured from its content. */
import { SIZE_COLS, type PlacedWidget, type WidgetId, type WidgetSize } from './homeLayout';

export const GRID_COLS = 12;

export interface Spot {
  x: number;
  y: number;
}

export interface Box extends Spot {
  id: WidgetId;
  w: number;
  h: number;
}

/** How tight the grid is: `true` under the tablet breakpoint, `'phone'` when every widget needs the full row. */
export type Narrow = boolean | 'phone';

/** Columns a size spans. On a narrow Home a third becomes a half and the rest the full row; on a phone all are full. */
export function colsFor(size: WidgetSize, narrow: Narrow): number {
  if (!narrow) return SIZE_COLS[size];
  if (narrow === 'phone') return 12;
  return size === 's' ? 6 : size === 'm' || size === 'l' ? 12 : 12;
}

const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Moves `box` down until it overlaps nothing already placed. */
function dropBelow(box: Box, placed: Box[]): Box {
  let hit = placed.find((p) => overlaps(box, p));
  while (hit) {
    box = { ...box, y: hit.y + hit.h };
    hit = placed.find((p) => overlaps(box, p));
  }
  return box;
}

/** The highest spot (then the leftmost) at or below `floor` where a box fits without overlapping. */
function firstFit(box: Box, placed: Box[], floor = 0): Box {
  const ys = [...new Set([floor, ...placed.map((p) => p.y + p.h)])].filter((y) => y >= floor).sort((a, b) => a - b);
  for (const y of ys) {
    for (let x = 0; x + box.w <= GRID_COLS; x++) {
      const at = { ...box, x, y };
      if (!placed.some((p) => overlaps(at, p))) return at;
    }
  }
  return { ...box, x: 0, y: Math.max(floor, ...placed.map((p) => p.y + p.h)) };
}

/**
 * Lays out the widgets. Placed widgets keep their spot unless something above them is in the way.
 * A widget being moved (`moving`) always sits exactly where it is put, so it stays under the
 * pointer. Only widgets it actually covers make room: one that starts above it moves up to just
 * above it when there is space there (so two widgets swap), anything else moves down below it.
 * Widgets with no position fill the first gap that fits, side by side. When some widgets are placed
 * they only fill below all of them, so a widget just added never lands in a gap left on purpose.
 */
export function resolveLayout(
  list: PlacedWidget[],
  heights: Partial<Record<WidgetId, number>>,
  narrow: Narrow,
  moving?: { id: WidgetId } & Spot
): Box[] {
  const box = (w: PlacedWidget, at?: Spot): Box => {
    const width = colsFor(w.size, narrow);
    const spot = at ?? (w.y === undefined ? { x: 0, y: 0 } : { x: w.x ?? 0, y: w.y });
    return { id: w.id, w: width, h: heights[w.id] ?? 40, x: Math.max(0, Math.min(spot.x, GRID_COLS - width)), y: Math.max(0, spot.y) };
  };
  const placed: Box[] = [];
  const mover = moving && list.find((w) => w.id === moving.id);
  const held = mover ? box(mover, moving) : null;
  if (held) placed.push(held);

  const positioned = list.filter((w) => w.id !== moving?.id && w.y !== undefined).map((w) => box(w)).sort((a, b) => a.y - b.y || a.x - b.x);
  for (const b of positioned) {
    if (held && overlaps(b, held) && b.y < held.y) {
      const up = { ...b, y: held.y - b.h };
      if (up.y >= 0 && !placed.some((p) => overlaps(up, p))) {
        placed.push(up);
        continue;
      }
    }
    placed.push(dropBelow(b, placed));
  }
  const auto = list.filter((w) => w.id !== moving?.id && w.y === undefined);
  const floor = Math.max(0, ...placed.map((p) => p.y + p.h));
  for (const w of auto) placed.push(firstFit(box(w), placed, floor));
  return placed;
}

/**
 * The spots to store after a widget is moved. On a wide Home that is where every widget now sits.
 * On a narrow one (a small window, or a side panel open) widths are remapped and columns clamped,
 * so storing every drawn spot would overwrite the desktop arrangement. There only the moved widget
 * is stored, clamped back into 12 columns, and every other widget keeps its wide-screen spot.
 */
export function spotsToSave(
  layout: PlacedWidget[],
  drawn: Box[],
  movedId: WidgetId,
  heights: Partial<Record<WidgetId, number>>,
  narrow: Narrow
): Map<WidgetId, Spot> {
  if (!narrow) return new Map(drawn.map((b) => [b.id, { x: b.x, y: b.y }]));
  const at = new Map(resolveLayout(layout, heights, false).map((b) => [b.id, { x: b.x, y: b.y }]));
  const moved = drawn.find((b) => b.id === movedId);
  const widget = layout.find((w) => w.id === movedId);
  if (moved && widget) at.set(movedId, { x: Math.min(moved.x, GRID_COLS - SIZE_COLS[widget.size]), y: moved.y });
  return at;
}
