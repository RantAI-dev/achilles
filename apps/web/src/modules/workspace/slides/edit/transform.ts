/* Move, resize and turn of boxes, from where they stood when the drag or key began. */
import type { Frame, SlideElement } from '../deck';
import { bounds, center, turned, union, type GuideLine, type Point, type Snap } from './geometry';

const REACH = 51_206_400;
const TURN = 21_600_000;

export interface Item {
  id: string;
  frame: Frame;
  rot: number;
  flipH: boolean;
  flipV: boolean;
  /** A table has no turn and no flip. */
  turns: boolean;
}

/** As the deck stores it. */
export type Flip = 'h' | 'v' | 'hv' | null;
export interface Placement {
  frame: Frame;
  rot: number;
  flip: Flip;
}
export type Placements = Record<string, Placement>;
export type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export const HANDLES: Record<Handle, readonly [across: number, down: number]> = {
  nw: [-1, -1], n: [0, -1], ne: [1, -1], e: [1, 0], se: [1, 1], s: [0, 1], sw: [-1, 1], w: [-1, 0],
};

export const itemOf = ({ id, kind, frame, rot, flipH, flipV }: SlideElement): Item => ({ id, frame, rot, flipH, flipV, turns: kind !== 'table' });

const flipOf = (h: boolean, v: boolean): Flip => (h && v ? 'hv' : h ? 'h' : v ? 'v' : null);
const clamp = (value: number, low: number) => Math.min(Math.max(Math.round(value), low), REACH) || 0;

export function placement({ rot, flipH, flipV, turns }: Item, [x, y, w, h]: Frame): Placement {
  return {
    frame: [clamp(x, -REACH), clamp(y, -REACH), clamp(w, 0), clamp(h, 0)],
    rot: turns ? (((Math.round(rot) % TURN) + TURN) % TURN) : 0,
    flip: turns ? flipOf(flipH, flipV) : null,
  };
}

export const samePlacement = (a: Placement, b: Placement) =>
  a.rot === b.rot && a.flip === b.flip && a.frame.every((value, i) => value === b.frame[i]);

const places = (start: readonly Item[], place: (item: Item) => Placement): Placements =>
  Object.fromEntries(start.map((item) => [item.id, place(item)]));

const boundsOf = (start: readonly Item[]) => union(start.map((item) => bounds(item.frame, item.rot)));

export interface MoveOptions {
  /** Only along the axis moved furthest. */
  axis?: boolean;
  guides?: (moving: Frame) => Snap;
}

export function move(start: readonly Item[], [byX, byY]: Point, { axis, guides }: MoveOptions = {}): { places: Placements; lines: GuideLine[] } {
  const held = axis ? (Math.abs(byX) >= Math.abs(byY) ? 'y' : 'x') : null;
  let [dx, dy] = [held === 'x' ? 0 : byX, held === 'y' ? 0 : byY];
  let lines: GuideLine[] = [];
  if (guides) {
    const [x, y, w, h] = boundsOf(start);
    const snap = guides([x + dx, y + dy, w, h]);
    if (held !== 'x') dx += snap.dx;
    if (held !== 'y') dy += snap.dy;
    lines = snap.lines.filter((line) => line.axis !== held);
  }
  return { places: places(start, (item) => placement(item, [item.frame[0] + dx, item.frame[1] + dy, item.frame[2], item.frame[3]])), lines };
}

export interface ResizeOptions {
  keepRatio: boolean;
  fromCentre: boolean;
}

/**
 * The signed sizes a drag of the handle gives a box, negative past the other side, and the middle
 * that keeps the opposite corner in place.
 */
function sized(frame: Frame, rot: number, handle: Handle, by: Point, { keepRatio, fromCentre }: ResizeOptions) {
  const [, , w, h] = frame;
  const [across, down] = HANDLES[handle];
  const [dx, dy] = turned(by, [0, 0], -rot);
  const both = fromCentre ? 2 : 1;
  let [width, height] = [w + across * dx * both, h + down * dy * both];
  if (keepRatio && w && h) {
    const [sx, sy] = [width / w, height / h];
    const scale = across && down ? Math.max(Math.abs(sx), Math.abs(sy)) : Math.abs(across ? sx : sy);
    width = w * scale * (across && sx < 0 ? -1 : 1);
    height = h * scale * (down && sy < 0 ? -1 : 1);
  }
  const whole = (value: number) => (value < 0 ? -1 : 1) * clamp(Math.abs(value), 0);
  [width, height] = [whole(width), whole(height)];
  const [cx, cy] = center(frame);
  // From the side or corner that stays to the new middle, along the box's own axes.
  const middle: Point = fromCentre ? [cx, cy] : [cx + (across * (width - w)) / 2, cy + (down * (height - h)) / 2];
  const anchor: Point = fromCentre ? [cx, cy] : [cx - (across * w) / 2, cy - (down * h) / 2];
  return { width, height, middle: turned(middle, [cx, cy], rot), anchor };
}

const about = ([cx, cy]: Point, w: number, h: number): Frame => [cx - w / 2, cy - h / 2, w, h];

export function resize(start: readonly Item[], handle: Handle, by: Point, options: ResizeOptions): Placements {
  if (start.length === 1) {
    const [item] = start;
    const { width, height, middle } = sized(item.frame, item.rot, handle, by, options);
    const flipped = { ...item, flipH: item.flipH !== width < 0, flipV: item.flipV !== height < 0 };
    return places(start, () => placement(flipped, about(middle, Math.abs(width), Math.abs(height))));
  }
  // Whole, so that a drag back to where it began scales by exactly 1.
  const [x, y, w, h] = boundsOf(start);
  const box: Frame = [Math.round(x), Math.round(y), Math.round(w), Math.round(h)];
  const { width, height, anchor } = sized(box, 0, handle, by, options);
  const [sx, sy] = [box[2] ? width / box[2] : 1, box[3] ? height / box[3] : 1];
  return places(start, (item) => {
    const [x, y] = center(item.frame);
    const middle: Point = [anchor[0] + (x - anchor[0]) * sx, anchor[1] + (y - anchor[1]) * sy];
    const mirrored = {
      ...item,
      // One mirror turns a turn the other way round; two are a half turn, which keeps it.
      rot: sx < 0 !== sy < 0 ? -item.rot : item.rot,
      flipH: item.flipH !== sx < 0,
      flipV: item.flipV !== sy < 0,
    };
    return placement(mirrored, about(middle, item.frame[2] * Math.abs(sx), item.frame[3] * Math.abs(sy)));
  });
}

/** `angle` is clockwise, in 1/60000 of a degree; with a `step`, turns end on its multiples. */
export function rotate(start: readonly Item[], angle: number, { step }: { step?: number } = {}): Placements {
  const stepped = (value: number) => (step ? Math.round(value / step) * step : value);
  if (start.length === 1) {
    const [item] = start;
    return item.turns ? places(start, () => placement({ ...item, rot: stepped(item.rot + angle) }, item.frame)) : {};
  }
  const by = stepped(angle);
  const pivot = center(boundsOf(start));
  return places(start, (item) =>
    placement({ ...item, rot: item.rot + by }, about(turned(center(item.frame), pivot, by), item.frame[2], item.frame[3])),
  );
}
