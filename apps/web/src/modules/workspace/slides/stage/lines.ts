import type { LineEnd } from '../deck';
import { ratio, round } from './units';

type Point = readonly [number, number];
/** A straight piece has two points, a curved one four. */
type Piece = Point[];

export interface Head {
  d: string;
  /** Drawn as a stroke, not filled. */
  open: boolean;
}

export interface LineShape {
  /** The whole line, for the pointer. */
  full: string;
  /** The line as stroked: it ends inside a solid point, which its own width would blunt. */
  stroke: string;
  heads: Head[];
}

function corners(geom: string, w: number, h: number, adjust: readonly number[] | null): Point[] {
  const share = (i: number) => ratio(adjust?.[i] ?? 50_000);
  const [x1, y2, x3] = [w * share(0), h * share(1), w * share(2)];
  switch (/Connector([2-5])$/.exec(geom)?.[1]) {
    case '2':
      return [[0, 0], [w, 0], [w, h]];
    case '3':
      return [[0, 0], [x1, 0], [x1, h], [w, h]];
    case '4':
      return [[0, 0], [x1, 0], [x1, y2], [w, y2], [w, h]];
    case '5':
      return [[0, 0], [x1, 0], [x1, y2], [x3, y2], [x3, h], [w, h]];
    default:
      return [[0, 0], [w, h]];
  }
}

const toward = (from: Point, to: Point, share: number): Point => [from[0] + (to[0] - from[0]) * share, from[1] + (to[1] - from[1]) * share];

function pieces(geom: string, points: Point[]): Piece[] {
  if (!geom.startsWith('curved') || points.length < 3) return points.slice(1).map((point, i) => [points[i], point]);
  // Each corner becomes one curve, from the middle of the piece before it to the middle of the one after.
  const last = points.length - 2;
  return points.slice(1, -1).map((corner, i) => {
    const from = i === 0 ? points[0] : toward(points[i], corner, 0.5);
    const to = i + 1 === last ? points[i + 2] : toward(corner, points[i + 2], 0.5);
    return [from, toward(from, corner, 0.5), toward(to, corner, 0.5), to];
  });
}

const at = ([x, y]: Point) => `${round(x) || 0} ${round(y) || 0}`;

function pathOf(line: Piece[]): string {
  return [`M ${at(line[0][0])}`, ...line.map((piece) => `${piece.length === 2 ? 'L' : 'C'} ${piece.slice(1).map(at).join(' ')}`)].join(' ');
}

/** The unit vector the line points in where it arrives at its first point. */
function outward(points: Point[]): Point {
  const [tip] = points;
  const before = points.find((point) => Math.hypot(point[0] - tip[0], point[1] - tip[1]) > 1e-6);
  if (!before) return [1, 0];
  const length = Math.hypot(tip[0] - before[0], tip[1] - before[1]);
  return [(tip[0] - before[0]) / length, (tip[1] - before[1]) / length];
}

function head(kind: LineEnd, tip: Point, [ux, uy]: Point, size: number): Head | null {
  /** `back` against the direction of the point, `side` across it. */
  const p = (back: number, side: number) => at([tip[0] - ux * back - uy * side, tip[1] - uy * back + ux * side]);
  const half = size / 2;
  switch (kind) {
    case 'none':
      return null;
    case 'triangle':
      return { d: `M ${p(0, 0)} L ${p(size, half)} L ${p(size, -half)} Z`, open: false };
    case 'stealth':
      return { d: `M ${p(0, 0)} L ${p(size, half)} L ${p(size * 0.6, 0)} L ${p(size, -half)} Z`, open: false };
    case 'diamond':
      return { d: `M ${p(-half, 0)} L ${p(0, half)} L ${p(half, 0)} L ${p(0, -half)} Z`, open: false };
    case 'oval': {
      const to = (back: number) => `A ${round(half)} ${round(half)} 0 0 1 ${p(back, 0)}`;
      return { d: `M ${p(-half, 0)} ${to(half)} ${to(-half)} Z`, open: false };
    }
    case 'arrow':
      return { d: `M ${p(size, half)} L ${p(0, 0)} L ${p(size, -half)}`, open: true };
  }
}

/** How far the stroke stops short of the point, as a share of the end's size. */
const SHORT: Partial<Record<LineEnd, number>> = { triangle: 0.6, stealth: 0.5 };

/** Moves the first point of a piece back along the line, with the control point that steers it there. */
function shortened(piece: Piece, by: number): Piece {
  const [ux, uy] = outward(piece);
  const length = Math.hypot(piece[piece.length - 1][0] - piece[0][0], piece[piece.length - 1][1] - piece[0][1]);
  if (by <= 0 || length <= by) return piece;
  const moved = ([x, y]: Point): Point => [x - ux * by, y - uy * by];
  return piece.map((point, i) => (i === 0 || (i === 1 && piece.length === 4) ? moved(point) : point));
}

export function lineShape(
  geom: string,
  w: number,
  h: number,
  adjust: readonly number[] | null,
  ends: readonly [LineEnd, LineEnd],
  width: number,
): LineShape {
  const line = pieces(geom, corners(geom, w, h, adjust));
  // Three widths, and never smaller than for a line of two points' width.
  const size = 3 * Math.max(width, 8 / 3);
  const starting = line.flat();
  const ending = [...starting].reverse();
  const heads = [head(ends[0], starting[0], outward(starting), size), head(ends[1], ending[0], outward(ending), size)];
  const stroked = [...line];
  stroked[0] = shortened(stroked[0], size * (SHORT[ends[0]] ?? 0));
  const last = stroked.length - 1;
  stroked[last] = shortened([...stroked[last]].reverse(), size * (SHORT[ends[1]] ?? 0)).reverse();
  return { full: pathOf(line), stroke: pathOf(stroked), heads: heads.filter((one): one is Head => one !== null) };
}
