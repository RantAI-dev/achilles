import { describe, expect, it } from 'bun:test';
import { shapePath } from '../shapes/shapePath';

const SHAPES = `rect roundRect round1Rect round2SameRect snip1Rect ellipse triangle rtTriangle diamond parallelogram trapezoid
  pentagon hexagon octagon star4 star5 star6 star8 rightArrow leftArrow upArrow downArrow leftRightArrow upDownArrow homePlate
  chevron plus donut pie arc blockArc heart cloud wedgeRectCallout wedgeRoundRectCallout wedgeEllipseCallout leftBracket
  rightBracket leftBrace rightBrace bracketPair flowChartProcess flowChartDecision flowChartTerminator flowChartDocument
  flowChartInputOutput flowChartConnector can cube`.split(/\s+/);

type Point = [number, number];

/** Points along an SVG arc of an unturned ellipse (SVG 1.1, appendix F.6). */
function alongArc(from: Point, [rx, ry, , large, sweep, x, y]: number[]): Point[] {
  if (!rx || !ry) return [[x, y]];
  const [hx, hy] = [(from[0] - x) / 2 / rx, (from[1] - y) / 2 / ry];
  const gap = hx * hx + hy * hy;
  if (gap < 1e-18) return [[x, y]];
  const grow = Math.max(1, Math.sqrt(gap));
  const [ux, uy] = [hx / grow, hy / grow];
  const out = Math.sqrt(Math.max(0, 1 / (ux * ux + uy * uy) - 1)) * (large === sweep ? -1 : 1);
  const [cx, cy] = [(from[0] + x) / 2 + out * uy * rx, (from[1] + y) / 2 - out * ux * ry];
  const angle = (px: number, py: number) => Math.atan2((py - cy) / ry, (px - cx) / rx);
  const start = angle(...from);
  let span = angle(x, y) - start;
  if (sweep && span < 0) span += 2 * Math.PI;
  if (!sweep && span > 0) span -= 2 * Math.PI;
  return Array.from({ length: 13 }, (_, i) => [cx + grow * rx * Math.cos(start + (span * i) / 12), cy + grow * ry * Math.sin(start + (span * i) / 12)]);
}

/** Every point a path can reach: ends, the control points that hold its curves, and points along its arcs. */
function reach(d: string): Point[] {
  const points: Point[] = [];
  let at: Point = [0, 0];
  for (const [, command, rest] of d.matchAll(/([MLCA])([^MLCAZ]*)/g)) {
    const n = rest.trim().split(/\s+/).map(Number);
    if (command === 'A') points.push(...alongArc(at, n));
    else for (let i = 0; i < n.length; i += 2) points.push([n[i], n[i + 1]]);
    at = [n[n.length - 2], n[n.length - 1]];
  }
  return points;
}

const SIZES: Point[] = [[0, 0], [0, 100], [100, 0], [1, 1], [3, 5000], [5000, 3], [5376, 5376], [51_206_400, 51_206_400]];
const ADJUSTS = [null, [0, 0, 0], [-1e9, -1e9, -1e9], [1e9, 1e9, 1e9], [1e9, -1e9, 1e9], [-1e9, 1e9, -1e9], [NaN, Infinity]];

describe('every shape at the edges of its range', () => {
  for (const geom of SHAPES) {
    it(`${geom} stays finite and in its box`, () => {
      // The tip of a callout points where it is told, which may be anywhere.
      const callout = geom.endsWith('Callout');
      const wrong: string[] = [];
      for (const [w, h] of SIZES) {
        for (const adjust of ADJUSTS) {
          const { d, fill, text } = shapePath(geom, w, h, adjust);
          const where = `${w}x${h} ${adjust}`;
          if (/NaN|Infinity/.test(d + (fill ?? '') + text.join(' '))) wrong.push(`not finite at ${where}`);
          // Room for the rounding of a path's numbers and what it does to an arc.
          const inside = ([x, y]: Point) => x >= -0.05 && y >= -0.05 && x <= w + 0.05 && y <= h + 0.05;
          if (!callout && !reach(`${d} ${fill ?? ''}`).every(inside)) wrong.push(`out of the box at ${where}`);
          if (text[2] < 0 || text[3] < 0) wrong.push(`text of negative size at ${where}`);
        }
      }
      expect(wrong).toEqual([]);
    });
  }
});
