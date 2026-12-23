// What a box that fits its text writes when its text closes: a new height, or how far the text shrinks.
import type { Frame, ShapeBox } from '../deck';
import { shapePath } from '../stage/shapes/shapePath';
import { EMU_PER_PX, px } from '../stage/units';

export type Shrink = readonly [fontScale: number, spaceCut: number];

/** From the whole size down, as PowerPoint shrinks. */
export const SHRINKS: readonly Shrink[] = [
  [100_000, 0], [92_500, 0], [92_500, 10_000], [85_000, 10_000], [85_000, 20_000], [77_500, 20_000], [70_000, 20_000],
  [62_500, 20_000], [55_000, 20_000], [47_500, 20_000], [40_000, 20_000], [32_500, 20_000], [25_000, 20_000],
];

/** Fonts differ a little from machine to machine. A smaller difference than these is not written. */
const LEAST_PX = 3;
const LEAST_SCALE = 5_000;

/** The room for text in a box, without its insets, in pixels. */
function room({ geom, adjust, text: { inset } }: ShapeBox, w: number, h: number): number {
  return shapePath(geom, w, h, adjust).text[3] - px(inset[1]) - px(inset[3]);
}

/** The frame that holds a text `height` pixels high, or `null` when it is as good as the present one. */
export function grown(element: ShapeBox, height: number): Frame | null {
  const [x, y, w, h] = element.frame;
  let next = px(h);
  // The room of a shape may grow slower than the shape itself.
  for (let i = 0; i < 20; i += 1) {
    const missing = height - room(element, px(w), next);
    if (Math.abs(missing) < 0.5) break;
    next = Math.max(1, next + missing);
  }
  const by = Math.round(next * EMU_PER_PX) - h;
  if (Math.abs(px(by)) < LEAST_PX) return null;
  // The side that the text stands on stays where it is, also in a turned box, whose middle then moves.
  const { vAlign } = element.text;
  const side = (vAlign === 'top' ? 1 : vAlign === 'bottom' ? -1 : 0) * (element.flipV ? -1 : 1);
  const angle = (element.rot / 60_000) * (Math.PI / 180);
  const shift = (side * by) / 2;
  return [Math.round(x - shift * Math.sin(angle)), Math.round(y + shift * Math.cos(angle) - by / 2), w, h + by];
}

/** The first shrink whose text fits, or `null` when it is as good as the present one. */
export function shrunk(element: ShapeBox, heightAt: (shrink: Shrink) => number): Shrink | null {
  const { fit } = element.text;
  if (typeof fit === 'string') return null;
  const [, , w, h] = element.frame;
  const most = room(element, px(w), px(h)) + 0.5;
  const next = SHRINKS.find((shrink) => heightAt(shrink) <= most) ?? SHRINKS[SHRINKS.length - 1];
  return Math.abs(next[0] - fit[0]) < LEAST_SCALE && Math.abs(next[1] - fit[1]) < LEAST_SCALE ? null : next;
}
