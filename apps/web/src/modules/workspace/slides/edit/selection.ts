/* Which boxes of one page are selected, and what a click or a drawn box makes of that. */
import { useCallback, useState } from 'react';
import type { Frame, SlideElement } from '../deck';
import { bounds, corners, type Point } from './geometry';
import type { Hit } from './hitTest';

const holds = (selection: readonly string[], ids: readonly string[]) => ids.every((id) => selection.includes(id));

/** What is selected once the pointer goes down on a box. */
export function pressed(selection: readonly string[], { id, ids }: Hit, shift: boolean): readonly string[] {
  if (shift) {
    return holds(selection, ids) ? selection.filter((other) => !ids.includes(other)) : [...selection, ...ids.filter((other) => !selection.includes(other))];
  }
  if (selection.includes(id)) return selection;
  const inside = selection.length > 0 && selection.length < ids.length && holds(ids, selection);
  return inside ? [id] : ids;
}

/** What is selected once it comes up again without a drag; `before` is what it was at the press. */
export function released(before: readonly string[], hit: Hit): readonly string[] {
  const { id, ids } = hit;
  if (!before.includes(id)) return pressed(before, hit, false);
  if (ids.length > 1 && before.length === ids.length && holds(before, ids)) return [id];
  return holds(ids, before) ? before : ids;
}

const project = (points: readonly Point[], [ax, ay]: Point) => {
  const on = points.map(([x, y]) => x * ax + y * ay);
  return [Math.min(...on), Math.max(...on)];
};

/** Whether a turned frame and an upright one touch: no side of either holds them apart. */
function touches(element: SlideElement, area: Frame): boolean {
  const [x, y, w, h] = area;
  const [bx, by, bw, bh] = bounds(element.frame, element.rot);
  if (bx > x + w || bx + bw < x || by > y + h || by + bh < y) return false;
  const box = corners(element.frame, element.rot);
  const drawn = corners(area, 0);
  return [0, 1].every((side) => {
    const [from, to] = [box[side], box[side + 1]];
    const normal: Point = [from[1] - to[1], to[0] - from[0]];
    const [a, b] = [project(box, normal), project(drawn, normal)];
    return a[0] <= b[1] && b[0] <= a[1];
  });
}

/** The ids of the boxes `area` touches, with the rest of their groups. */
export function inBox(elements: readonly SlideElement[], area: Frame): string[] {
  const hit = elements.filter((element) => touches(element, area));
  const groups = new Set(hit.map((element) => element.group));
  return elements.filter((element) => hit.includes(element) || (element.group !== null && groups.has(element.group))).map((element) => element.id);
}

/** The selection of the page `page`, whose boxes are `live`. */
export function useSelection(page: string, live: readonly string[]) {
  const [held, setHeld] = useState<{ page: string; ids: readonly string[] }>({ page, ids: [] });
  const ids = held.page === page ? held.ids.filter((id) => live.includes(id)) : [];
  // Stored during the render, so that no frame shows a box that is gone as selected.
  if (held.page !== page || ids.length !== held.ids.length) setHeld({ page, ids });
  const select = useCallback((next: readonly string[]) => setHeld({ page, ids: next }), [page]);
  return [held.page === page && ids.length === held.ids.length ? held.ids : ids, select] as const;
}
