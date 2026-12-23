import type { Point } from './geometry';

export interface Outline {
  points: Point[];
  closed: boolean;
}

const STEPS = 16;

/** Points along an SVG arc of an unturned ellipse, its start left out (SVG 1.1, appendix F.6). */
function alongArc(from: Point, [rx, ry, , large, sweep, x, y]: number[]): Point[] {
  const [hx, hy] = [(from[0] - x) / 2 / (rx || 1), (from[1] - y) / 2 / (ry || 1)];
  const gap = hx * hx + hy * hy;
  if (!rx || !ry || gap < 1e-18) return [[x, y]];
  const grow = Math.max(1, Math.sqrt(gap));
  const [ux, uy] = [hx / grow, hy / grow];
  const out = Math.sqrt(Math.max(0, 1 / (ux * ux + uy * uy) - 1)) * (large === sweep ? -1 : 1);
  const [cx, cy] = [(from[0] + x) / 2 + out * uy * rx, (from[1] + y) / 2 - out * ux * ry];
  const angle = (px: number, py: number) => Math.atan2((py - cy) / ry, (px - cx) / rx);
  const start = angle(...from);
  let span = angle(x, y) - start;
  if (sweep && span < 0) span += 2 * Math.PI;
  if (!sweep && span > 0) span -= 2 * Math.PI;
  return Array.from({ length: STEPS }, (_, i) => {
    const turn = start + (span * (i + 1)) / STEPS;
    return [cx + grow * rx * Math.cos(turn), cy + grow * ry * Math.sin(turn)];
  });
}

function alongCurve([ax, ay]: Point, [bx, by, cx, cy, dx, dy]: number[]): Point[] {
  return Array.from({ length: STEPS }, (_, i) => {
    const t = (i + 1) / STEPS;
    const [a, b, c, d] = [(1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3];
    return [a * ax + b * bx + c * cx + d * dx, a * ay + b * by + c * cy + d * dy];
  });
}

/** A path of the stage (M, L, C, A and Z) as polylines. */
export function outlines(d: string): Outline[] {
  const found: Outline[] = [];
  for (const [, command, rest] of d.matchAll(/([MLCAZ])([^MLCAZ]*)/g)) {
    const n = rest.trim().split(/\s+/).map(Number);
    const line = found[found.length - 1];
    if (command === 'M') found.push({ points: [[n[0], n[1]]], closed: false });
    else if (command === 'Z') line.closed = true;
    else {
      const from = line.points[line.points.length - 1];
      if (command === 'L') line.points.push([n[0], n[1]]);
      else line.points.push(...(command === 'C' ? alongCurve(from, n) : alongArc(from, n)));
    }
  }
  return found;
}

/** Whether a fill of these outlines covers the point, by the nonzero rule SVG draws with. */
export function covers(lines: readonly Outline[], [x, y]: Point): boolean {
  let winding = 0;
  for (const { points } of lines) {
    points.forEach(([ax, ay], i) => {
      const [bx, by] = points[(i + 1) % points.length];
      if (ay <= y === by <= y) return;
      if (ax + ((y - ay) / (by - ay)) * (bx - ax) > x) winding += by > ay ? 1 : -1;
    });
  }
  return winding !== 0;
}

function toSegment([x, y]: Point, [ax, ay]: Point, [bx, by]: Point): number {
  const [dx, dy] = [bx - ax, by - ay];
  const length = dx * dx + dy * dy;
  const t = length ? Math.min(Math.max(((x - ax) * dx + (y - ay) * dy) / length, 0), 1) : 0;
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}

export function distance(lines: readonly Outline[], point: Point): number {
  let nearest = Infinity;
  for (const { points, closed } of lines) {
    for (let i = closed ? 0 : 1; i < points.length; i += 1) {
      nearest = Math.min(nearest, toSegment(point, points[(i || points.length) - 1], points[i]));
    }
  }
  return nearest;
}
