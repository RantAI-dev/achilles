// Where a box that is being drawn comes to stand. Lengths are EMU.
import type { Frame } from '../deck';
import type { Flip } from '../model/actions';
import type { Point } from '../edit/geometry';

export type Tool = { kind: 'text' } | { kind: 'shape' | 'line'; geom: string };
export interface Drawn {
  frame: Frame;
  flip: Flip;
}

/** The size a click gives, or the middle of the slide. */
const USUAL: Record<Tool['kind'], readonly [number, number]> = { text: [3_657_600, 457_200], shape: [1_828_800, 1_828_800], line: [1_828_800, 0] };

export const usualAt = (tool: Tool, [x, y]: Point): Drawn => ({ frame: [Math.round(x), Math.round(y), ...USUAL[tool.kind]], flip: null });

export function middle(tool: Tool, [width, height]: readonly [number, number]): Drawn {
  const [w, h] = USUAL[tool.kind];
  return usualAt(tool, [(width - w) / 2, (height - h) / 2]);
}

/** From where the pointer went down to where it is. A line keeps its direction as a flip. */
export function drawn(tool: Tool, [x1, y1]: Point, [x2, y2]: Point): Drawn {
  const frame: Frame = [Math.round(Math.min(x1, x2)), Math.round(Math.min(y1, y2)), Math.round(Math.abs(x2 - x1)), Math.round(Math.abs(y2 - y1))];
  const [h, v] = [x2 < x1, y2 < y1];
  return { frame, flip: tool.kind !== 'line' ? null : h && v ? 'hv' : h ? 'h' : v ? 'v' : null };
}
