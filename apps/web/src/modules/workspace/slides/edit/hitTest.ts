import type { Page, ShapeBox, SlideElement } from '../deck';
import { lineShape } from '../stage/lines';
import { shapePath } from '../stage/shapes/shapePath';
import { toFrame, type Point } from './geometry';
import { covers, distance, outlines } from './pathPoints';

export interface Hit {
  id: string;
  /** The box with all of its group, in drawing order. */
  ids: string[];
}

const inBox = ([x, y]: Point, [left, top, w, h]: readonly number[], tolerance: number) =>
  x >= left - tolerance && y >= top - tolerance && x <= left + w + tolerance && y <= top + h + tolerance;

function onShape(element: ShapeBox, point: Point, w: number, h: number, reach: number): boolean {
  const { d, fill, text } = shapePath(element.geom, w, h, element.adjust);
  if (element.fill.type !== 'none' && covers(outlines(fill ?? d), point)) return true;
  if (distance(outlines(d), point) <= reach) return true;
  // The words, or the prompt an empty placeholder shows in their place.
  return (!element.text.empty || !!element.placeholder) && inBox(point, text, 0);
}

function hits(element: SlideElement, at: Point, tolerance: number): boolean {
  const [, , w, h] = element.frame;
  const [x, y] = toFrame(at, element.frame, element.rot);
  // As the drawing is mirrored.
  const point: Point = [element.flipH ? w - x : x, element.flipV ? h - y : y];
  const box = [0, 0, w, h];
  if (element.kind === 'image' || element.kind === 'table') return inBox(point, box, tolerance);
  const reach = tolerance + (element.stroke.type === 'none' ? 0 : element.stroke.width / 2);
  if (element.kind === 'line') {
    const { full } = lineShape(element.geom, w, h, element.adjust, ['none', 'none'], 0);
    return distance(outlines(full), point) <= reach;
  }
  if (element.kind === 'text' && element.fill.type !== 'none') return inBox(point, box, tolerance);
  return onShape(element, point, w, h, reach);
}

/** The topmost box of the page's own at the point; `own` is the type of the page shown. */
export function hitTest(elements: readonly SlideElement[], point: Point, tolerance: number, own: Page['type'] = 'slide'): Hit | null {
  for (let i = elements.length - 1; i >= 0; i -= 1) {
    const element = elements[i];
    if (element.from !== own || !hits(element, point, tolerance)) continue;
    const { id, group } = element;
    const ids = group ? elements.filter((one) => one.from === own && one.group === group).map((one) => one.id) : [id];
    return { id, ids };
  }
  return null;
}
