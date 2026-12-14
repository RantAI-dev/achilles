/**
 * The shapes of the Achilles character. Each one is the same three strokes: the ring and two eyes.
 * A stroke is always the same number of points, so any shape can bend into any other.
 */
export type AchillesMood = 'idle' | 'loading' | 'error' | 'search' | 'chat' | 'sleep';

type Point = readonly [x: number, y: number];
interface Stroke {
  points: readonly Point[];
  width: number;
}
export interface AchillesShape {
  ring: readonly Point[];
  /** Degrees the whole drawing leans. */
  tilt: number;
  eyes: readonly [Stroke, Stroke];
}

export const RING_POINTS = 96;
export const EYE_POINTS = 13;

const RAD = Math.PI / 180;

/** A run of points along a circle, or an ellipse with `ry`; angles in degrees, clockwise on screen. */
function arc(cx: number, cy: number, r: number, from: number, to: number, ry = r): Point[] {
  return Array.from({ length: 41 }, (_, i) => {
    const a = (from + ((to - from) * i) / 40) * RAD;
    return [cx + r * Math.cos(a), cy + ry * Math.sin(a)] as const;
  });
}

/** Spreads `count` points evenly along a path, so a morph never bunches up. */
export function resample(path: readonly Point[], count: number): Point[] {
  const at = [0];
  for (let i = 1; i < path.length; i++) {
    at.push(at[i - 1]! + Math.hypot(path[i]![0] - path[i - 1]![0], path[i]![1] - path[i - 1]![1]));
  }
  const total = at[at.length - 1]!;
  let i = 1;
  return Array.from({ length: count }, (_, n) => {
    const want = (total * n) / (count - 1);
    while (i < path.length - 1 && at[i]! < want) i++;
    const span = at[i]! - at[i - 1]!;
    const t = span === 0 ? 0 : (want - at[i - 1]!) / span;
    const a = path[i - 1]!;
    const b = path[i]!;
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t] as const;
  });
}

/** A closed outline, always started at its lower right, so each point has a short way to its next place. */
function outline(path: readonly Point[]): Point[] {
  const dense = resample([...path, path[0]!], 721).slice(0, -1);
  const off = ([x, y]: Point) => Math.abs(Math.atan2(y - 50, x - 50) - 45 * RAD);
  const start = dense.reduce((best, p, i) => (off(p) < off(dense[best]!) ? i : best), 0);
  return resample([...dense.slice(start), ...dense.slice(0, start), dense[start]!], RING_POINTS);
}

const stroke = (path: readonly Point[], width: number): Stroke => ({ points: resample(path, EYE_POINTS), width });
const dot = (x: number, y: number, size: number): Stroke => stroke([[x, y], [x, y]], size);

const FACE = outline([...arc(66, 50, 24, -90, 90), ...arc(34, 50, 24, 90, 270)]);

export const SHAPES: Record<AchillesMood, AchillesShape> = {
  idle: { ring: FACE, tilt: -10, eyes: [dot(39, 50, 14), dot(61, 50, 14)] },
  sleep: { ring: FACE, tilt: -10, eyes: [stroke([[33, 51], [45, 51]], 4), stroke([[55, 51], [67, 51]], 4)] },
  // The ring opens and the eyes join into the dark segment that fills the gap, never touching the blue.
  loading: {
    ring: resample(arc(50, 50, 27, 64, 296), RING_POINTS),
    tilt: 0,
    eyes: [stroke(arc(50, 50, 27, -30, 0), 10), stroke(arc(50, 50, 27, 0, 30), 10)],
  },
  // A warning sign: one eye stretches into the line, the other is the dot.
  error: {
    ring: outline([...arc(50, 24, 7, -149, -31), ...arc(80, 73, 7, -31, 90), ...arc(20, 73, 7, 90, 211)]),
    tilt: 0,
    eyes: [stroke([[50, 38], [50, 52]], 9), dot(50, 66, 9.5)],
  },
  // A magnifier: the ring starts at the end of its handle.
  search: {
    ring: resample([[83, 83], ...arc(43, 43, 25, 45, 405)], RING_POINTS),
    tilt: 0,
    eyes: [dot(35, 43, 9), dot(51, 43, 9)],
  },
  // A speech bubble that looks back.
  chat: {
    ring: outline([...arc(64, 41, 24, -90, 90), [47, 65], [31, 80], ...arc(36, 41, 24, 102, 270)]),
    tilt: 0,
    eyes: [dot(39, 41, 12), dot(61, 41, 12)],
  },
};
