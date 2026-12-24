// Where a box that is being drawn comes to stand. Lengths are EMU.
import type { Frame } from '../deck';
import type { Flip } from '../model/actions';
import type { Point } from '../edit/geometry';

export type Tool = { kind: 'text' } | { kind: 'shape'; geom: string } | { kind: 'line'; geom: string } | { kind: 'table'; rows: number; cols: number };
export interface Drawn {
  frame: Frame;
  flip: Flip;
}

/** The size a click gives, or the middle of the slide. */
const USUAL: Record<Exclude<Tool['kind'], 'table'>, readonly [number, number]> = { text: [3_657_600, 457_200], shape: [1_828_800, 1_828_800], line: [1_828_800, 0] };
const CELL: readonly [number, number] = [1_219_200, 370_840];
const usual = (tool: Tool): readonly [number, number] => (tool.kind === 'table' ? [tool.cols * CELL[0], tool.rows * CELL[1]] : USUAL[tool.kind]);

export const usualAt = (tool: Tool, [x, y]: Point): Drawn => ({ frame: [Math.round(x), Math.round(y), ...usual(tool)], flip: null });

export function middle(tool: Tool, [width, height]: readonly [number, number]): Drawn {
  // A table of many rows or columns stays on the slide.
  const [w, h] = [Math.min(usual(tool)[0], Math.round(width * 0.9)), Math.min(usual(tool)[1], Math.round(height * 0.9))];
  return { frame: [Math.round((width - w) / 2), Math.round((height - h) / 2), w, h], flip: null };
}

/** From where the pointer went down to where it is. A line keeps its direction as a flip. */
export function drawn(tool: Tool, [x1, y1]: Point, [x2, y2]: Point): Drawn {
  const frame: Frame = [Math.round(Math.min(x1, x2)), Math.round(Math.min(y1, y2)), Math.round(Math.abs(x2 - x1)), Math.round(Math.abs(y2 - y1))];
  const [h, v] = [x2 < x1, y2 < y1];
  return { frame, flip: tool.kind !== 'line' ? null : h && v ? 'hv' : h ? 'h' : v ? 'v' : null };
}
