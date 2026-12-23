import type { Frame } from '../deck';
import { EMU_PER_PX } from '../stage/units';

export type Point = readonly [x: number, y: number];

/** The page point, in EMU, under a pointer for a stage whose outer box starts at `stage`. */
export const pagePoint = ([clientX, clientY]: Point, stage: { left: number; top: number }, scale: number): Point => [
  ((clientX - stage.left) / scale) * EMU_PER_PX,
  ((clientY - stage.top) / scale) * EMU_PER_PX,
];

/** Clockwise on screen, in 1/60000 of a degree, as frames are turned. */
export function turned([x, y]: Point, [cx, cy]: Point, rot: number): Point {
  if (!rot) return [x, y];
  const angle = (rot / 60_000) * (Math.PI / 180);
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  return [cx + (x - cx) * cos - (y - cy) * sin, cy + (x - cx) * sin + (y - cy) * cos];
}

export const center = ([x, y, w, h]: Frame): Point => [x + w / 2, y + h / 2];

/** The point seen from the frame before its turn: (0, 0) is its top left corner. */
export function toFrame(point: Point, frame: Frame, rot: number): Point {
  const [x, y] = turned(point, center(frame), -rot);
  return [x - frame[0], y - frame[1]];
}

/** Top left, top right, bottom right, bottom left, where the turn puts them. */
export function corners(frame: Frame, rot: number): Point[] {
  const [x, y, w, h] = frame;
  const middle = center(frame);
  return ([[x, y], [x + w, y], [x + w, y + h], [x, y + h]] as const).map((point) => turned(point, middle, rot));
}

export function around(points: readonly Point[]): Frame {
  if (!points.length) return [0, 0, 0, 0];
  const xs = points.map((point) => point[0]);
  const ys = points.map((point) => point[1]);
  const [left, top] = [Math.min(...xs), Math.min(...ys)];
  return [left, top, Math.max(...xs) - left, Math.max(...ys) - top];
}

export const bounds = (frame: Frame, rot: number): Frame => (rot ? around(corners(frame, rot)) : frame);

export const union = (frames: readonly Frame[]): Frame =>
  around(frames.flatMap(([x, y, w, h]): Point[] => [[x, y], [x + w, y + h]]));

export interface GuideLine {
  /** The axis it holds a box on. */
  axis: 'x' | 'y';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** One of a pair of equal gaps, not an edge or a middle. */
  gap: boolean;
}

/** What to add to a move so that a box lies on its guides, and the lines that show them. */
export interface Snap {
  dx: number;
  dy: number;
  lines: GuideLine[];
}
