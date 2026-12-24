// The cell of a table that a pointer is over.
import type { Page, TableBox, TableCell } from '../../deck';
import { pagePoint, toFrame, type Point } from '../../edit/geometry';
import { hitTest } from '../../edit/hitTest';
import { reach } from '../../edit/useDrag';
import { px } from '../../stage/units';
import { gridOf, shownAt, slotAt } from './area';
import { drawnHeights } from './drawn';

export interface Under {
  table: TableBox;
  cell: TableCell;
  /** On the outer border, where a press takes hold of the box. */
  edge: boolean;
  /** Of the page, in EMU. */
  point: Point;
}

/** `slide` is the element that holds the drawn page. `null` over anything else. */
export function cellUnder(page: Page, slide: Element, { clientX, clientY }: { clientX: number; clientY: number }): Under | null {
  const rect = slide.getBoundingClientRect();
  // 100 % where nothing is measured, as the slide is then drawn.
  const scale = rect.width / px(page.size[0]) || 1;
  const point = pagePoint([clientX, clientY], rect, scale);
  for (let i = page.elements.length - 1; i >= 0; i -= 1) {
    const element = page.elements[i];
    if (element.from !== page.type) continue;
    if (element.kind !== 'table') {
      if (hitTest([element], point, 0, page.type)) return null;
      continue;
    }
    const [x, y] = toFrame(point, element.frame, element.rot);
    const grid = gridOf(element, drawnHeights(slide, element));
    const slot = slotAt(grid, [x, y]);
    const cell = slot && shownAt(element, ...slot);
    if (!cell) continue;
    const band = reach(5, scale);
    const [width, height] = [grid.xs[grid.xs.length - 1], grid.ys[grid.ys.length - 1]];
    return { table: element, cell, edge: x < band || y < band || x > width - band || y > height - band, point };
  }
  return null;
}
