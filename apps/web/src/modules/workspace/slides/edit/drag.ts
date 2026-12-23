/* What a drag of the pointer makes of the boxes it took hold of. */
import type { Frame } from '../deck';
import { bounds, center, turned, union, type GuideLine, type Point, type Snap } from './geometry';
import { move, placement, resize, rotate, samePlacement, type Handle, type Item, type Placements } from './transform';

export type Grip = { type: 'move' } | { type: 'resize'; handle: Handle } | { type: 'turn' } | { type: 'end'; end: 0 | 1 };

/** Ctrl or Cmd is `ctrl`. */
export interface Mods {
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
}

export interface Dragged {
  places: Placements;
  lines: GuideLine[];
  /** Leave the boxes and place copies of them. */
  copy: boolean;
}

const STEP = 15 * 60_000;

/** Where a line starts and ends on the page. */
export function lineEnds({ frame, rot, flipH, flipV }: Item): [Point, Point] {
  const [x, y, w, h] = frame;
  const start: Point = [flipH ? x + w : x, flipV ? y + h : y];
  const end: Point = [flipH ? x : x + w, flipV ? y : y + h];
  return [turned(start, center(frame), rot), turned(end, center(frame), rot)];
}

function toEnd(item: Item, moved: 0 | 1, by: Point, stepped: boolean): Placements {
  const ends = lineEnds(item);
  const fixed = ends[1 - moved];
  let [dx, dy] = [ends[moved][0] + by[0] - fixed[0], ends[moved][1] + by[1] - fixed[1]];
  if (stepped) {
    const step = Math.PI / 12;
    const angle = Math.round(Math.atan2(dy, dx) / step) * step;
    const length = Math.hypot(dx, dy);
    [dx, dy] = [Math.round(Math.cos(angle) * length), Math.round(Math.sin(angle) * length)];
  }
  const free: Point = [fixed[0] + dx, fixed[1] + dy];
  const [start, end] = moved ? [fixed, free] : [free, fixed];
  const frame: Frame = [Math.min(start[0], end[0]), Math.min(start[1], end[1]), Math.abs(end[0] - start[0]), Math.abs(end[1] - start[1])];
  return { [item.id]: placement({ ...item, rot: 0, flipH: start[0] > end[0], flipV: start[1] > end[1] }, frame) };
}

function turnedBy(items: readonly Item[], from: Point, to: Point): number {
  const [cx, cy] = items.length === 1 ? center(items[0].frame) : center(union(items.map((item) => bounds(item.frame, item.rot))));
  const angleOf = ([x, y]: Point) => Math.atan2(y - cy, x - cx);
  return ((angleOf(to) - angleOf(from)) * 180 * 60_000) / Math.PI;
}

/** `from` is where the pointer went down and `to` where it is, both on the page. */
export function dragged(grip: Grip, items: readonly Item[], from: Point, to: Point, { shift, alt, ctrl }: Mods, guides?: (moving: Frame) => Snap): Dragged {
  const by: Point = [to[0] - from[0], to[1] - from[1]];
  if (grip.type === 'move') return { ...move(items, by, { axis: shift, guides: alt ? undefined : guides }), copy: ctrl };
  const places =
    grip.type === 'resize'
      ? resize(items, grip.handle, by, { keepRatio: shift, fromCentre: ctrl })
      : grip.type === 'turn'
        ? rotate(items, turnedBy(items, from, to), { step: shift ? STEP : undefined })
        : toEnd(items[0], grip.end, by, shift);
  return { places, lines: [], copy: false };
}

export const changed = (items: readonly Item[], places: Placements) =>
  items.some((item) => item.id in places && !samePlacement(placement(item, item.frame), places[item.id]));
