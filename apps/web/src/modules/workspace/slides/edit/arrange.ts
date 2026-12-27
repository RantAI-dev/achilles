/* Align, even spacing and centring. A turned box counts by its outer frame, and the chosen boxes of
 * one group move together. */
import type { Frame, SlideElement } from '../deck';
import { bounds, union } from './geometry';
import { itemOf, placement, type Placements } from './transform';

export type Align = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom';
export type Axis = 'x' | 'y';
type Size = readonly [number, number];

interface Unit {
  boxes: SlideElement[];
  frame: Frame;
}

/** What moves as one. */
export function units(chosen: readonly SlideElement[]): Unit[] {
  const found = new Map<string, SlideElement[]>();
  for (const box of chosen) {
    const key = box.group === null ? `box ${box.id}` : `group ${box.group}`;
    found.set(key, [...(found.get(key) ?? []), box]);
  }
  return [...found.values()].map((boxes) => ({ boxes, frame: union(boxes.map((box) => bounds(box.frame, box.rot))) }));
}

const shifted = ({ boxes }: Unit, dx: number, dy: number) =>
  boxes.map((box) => {
    const [x, y, w, h] = box.frame;
    return [box.id, placement(itemOf(box), [x + dx, y + dy, w, h])] as const;
  });

/** How far along its axis: 0 is the near edge, 1 the far one. */
const SHARE: Record<Align, readonly [Axis, number]> = {
  left: ['x', 0], center: ['x', 0.5], right: ['x', 1], top: ['y', 0], middle: ['y', 0.5], bottom: ['y', 1],
};

const along = (axis: Axis) => (axis === 'x' ? 0 : 1);
const move = (unit: Unit, axis: Axis, by: number) => shifted(unit, axis === 'x' ? by : 0, axis === 'y' ? by : 0);

/** One box is lined up with the slide, several with each other. */
export function align(chosen: readonly SlideElement[], how: Align, [width, height]: Size): Placements {
  const all = units(chosen);
  const whole: Frame = all.length === 1 ? [0, 0, width, height] : union(all.map((unit) => unit.frame));
  const [axis, share] = SHARE[how];
  const at = along(axis);
  const target = whole[at] + whole[at + 2] * share;
  return Object.fromEntries(all.flatMap((unit) => move(unit, axis, target - (unit.frame[at] + unit.frame[at + 2] * share))));
}

/** The first and the last stay, and the gaps between become alike. Needs three. */
export function distribute(chosen: readonly SlideElement[], axis: Axis): Placements {
  const at = along(axis);
  const middle = ({ frame }: Unit) => frame[at] + frame[at + 2] / 2;
  const all = units(chosen).sort((a, b) => middle(a) - middle(b));
  if (all.length < 3) return {};
  const first = all[0]!.frame;
  const last = all.at(-1)!.frame;
  const gap = (last[at] + last[at + 2] - first[at] - all.reduce((sum, unit) => sum + unit.frame[at + 2], 0)) / (all.length - 1);
  let next = first[at];
  return Object.fromEntries(
    all.flatMap((unit) => {
      const places = move(unit, axis, next - unit.frame[at]);
      next += unit.frame[at + 2] + gap;
      return places;
    }),
  );
}

/** The chosen ones, as one block, in the middle of the slide. */
export function centreOnPage(chosen: readonly SlideElement[], axis: Axis, page: Size): Placements {
  const all = units(chosen);
  const at = along(axis);
  const whole = union(all.map((unit) => unit.frame));
  const by = (page[at] - whole[at + 2]) / 2 - whole[at];
  return Object.fromEntries(all.flatMap((unit) => move(unit, axis, by)));
}
