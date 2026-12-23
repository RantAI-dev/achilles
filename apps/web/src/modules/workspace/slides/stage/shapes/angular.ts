import { clamp, part, polygon, rect, type Point, type Rect, type Shape } from './path';

const whole = (w: number, h: number) => ({
  d: polygon([[0, 0], [w, 0], [w, h], [0, h]]),
  text: rect(0, 0, w, h),
});

const diamond: Shape = (w, h) => ({
  d: polygon([[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]]),
  text: rect(w / 4, h / 4, w / 2, h / 2),
});

/** The top edge shifted right by `by`, the bottom edge by as much to the left. */
const slanted = (w: number, h: number, by: number) => polygon([[by, 0], [w, 0], [w - by, h], [0, h]]);

/** Points on an ellipse in turn, the first at the top; every other one on the inner ellipse. */
function around(w: number, h: number, cx: number, cy: number, rx: number, ry: number, count: number, inner?: number) {
  const steps = inner === undefined ? count : count * 2;
  return polygon(
    Array.from({ length: steps }, (_, i): Point => {
      const turn = (-0.5 + (2 * i) / steps) * Math.PI;
      const scale = inner !== undefined && i % 2 ? inner : 1;
      return [clamp(cx + rx * scale * Math.cos(turn), w), clamp(cy + ry * scale * Math.sin(turn), h)];
    }),
  );
}

const inside = (cx: number, cy: number, rx: number, ry: number): Rect =>
  rect(cx - rx * Math.SQRT1_2, cy - ry * Math.SQRT1_2, rx * Math.SQRT2, ry * Math.SQRT2);

/** `hf` and `vf` widen the ellipse the points lie on, so that they touch the sides of the box. */
function star(count: number, standard: number, hf?: [number, number], vf?: [number, number]): Shape {
  return (w, h, adjust) => {
    const inner = clamp(adjust(0, standard), 50_000) / 50_000;
    const wide = hf ? clamp(adjust(hf[0], hf[1]), hf[1]) / 100_000 : 1;
    const high = vf ? clamp(adjust(vf[0], vf[1]), vf[1]) / 100_000 : 1;
    const [cx, cy, rx, ry] = [w / 2, (h / 2) * high, (w / 2) * wide, (h / 2) * high];
    return { d: around(w, h, cx, cy, rx, ry, count, inner), text: inside(cx, cy, rx * inner, ry * inner) };
  };
}

/** An arrow along x from the left, `half` of its shaft to each side and `head` long. */
function arrowPoints(w: number, h: number, share: number, head: number): Point[] {
  const [mid, half] = [h / 2, (share * h) / 2];
  return [[0, mid - half], [w - head, mid - half], [w - head, 0], [w, mid], [w - head, h], [w - head, mid + half], [0, mid + half]];
}

function twoHeadPoints(w: number, h: number, share: number, head: number): Point[] {
  const [mid, half] = [h / 2, (share * h) / 2];
  return [
    [0, mid], [head, 0], [head, mid - half], [w - head, mid - half], [w - head, 0],
    [w, mid], [w - head, h], [w - head, mid + half], [head, mid + half], [head, h],
  ];
}

/**
 * The first adjust value is the thickness of the shaft, as a share of the box across the arrow; the
 * second the length of a head, as a share of the shorter side. `turn` sets an arrow built along x
 * into the box.
 */
function arrow(heads: 1 | 2, upright: boolean, turn: (point: Point, w: number, h: number) => Point): Shape {
  return (w, h, adjust) => {
    const [along, across] = upright ? [h, w] : [w, h];
    const share = clamp(adjust(0, 50_000), 100_000) / 100_000;
    const head = part(Math.min(w, h), adjust(1, 50_000), along / heads);
    const points = (heads === 1 ? arrowPoints : twoHeadPoints)(along, across, share, head);
    // The shaft, and as far into each head as the head is at least as wide.
    const start = heads === 1 ? 0 : head * share;
    const corners: Point[] = [
      [start, (across * (1 - share)) / 2],
      [along - head * share, (across * (1 + share)) / 2],
    ];
    const [a, b] = corners.map((point) => turn(point, w, h));
    return {
      d: polygon(points.map((point) => turn(point, w, h))),
      text: rect(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])),
    };
  };
}

/** A box that points right with a head `p` long, and with a notch as deep at its other end. */
function pointed(notched: boolean): Shape {
  return (w, h, adjust) => {
    const p = part(Math.min(w, h), adjust(0, 50_000), w);
    const points: Point[] = [[0, 0], [w - p, 0], [w, h / 2], [w - p, h], [0, h]];
    if (notched) points.push([p, h / 2]);
    return { d: polygon(points), text: notched ? rect(p, 0, w - 2 * p, h) : rect(0, 0, w - p / 2, h) };
  };
}

export const ANGULAR: Record<string, Shape> = {
  rect: whole,
  flowChartProcess: whole,
  diamond,
  flowChartDecision: diamond,
  // adj: the length of the cut off the top right corner, along both its edges.
  snip1Rect: (w, h, adjust) => {
    const cut = part(Math.min(w, h), adjust(0, 16_667), Math.min(w, h) / 2);
    return { d: polygon([[0, 0], [w - cut, 0], [w, cut], [w, h], [0, h]]), text: rect(0, cut / 2, w - cut / 2, h - cut / 2) };
  },
  // adj: where the top corner stands along the width.
  triangle: (w, h, adjust) => {
    const x = part(w, adjust(0, 50_000), w);
    return { d: polygon([[x, 0], [w, h], [0, h]]), text: rect(x / 2, h / 2, w / 2, h / 2) };
  },
  rtTriangle: (w, h) => ({ d: polygon([[0, 0], [w, h], [0, h]]), text: rect(0, h / 2, w / 2, h / 2) }),
  // adj: how far the top edge is shifted, a share of the shorter side.
  parallelogram: (w, h, adjust) => {
    const by = part(Math.min(w, h), adjust(0, 25_000), w);
    return { d: slanted(w, h, by), text: rect(by * 0.75, h / 4, w - by * 1.5, h / 2) };
  },
  flowChartInputOutput: (w, h) => ({ d: slanted(w, h, w / 5), text: rect(w / 5, 0, (w * 3) / 5, h) }),
  // adj: how far each end of the top edge is drawn in, a share of the shorter side.
  trapezoid: (w, h, adjust) => {
    const by = part(Math.min(w, h), adjust(0, 25_000), w / 2);
    return { d: polygon([[0, h], [by, 0], [w - by, 0], [w, h]]), text: rect(by * 0.75, h / 4, w - by * 1.5, (h * 3) / 4) };
  },
  // hf, vf: the factors that make a regular pentagon touch every side.
  pentagon: (w, h, adjust) => {
    const hf = clamp(adjust(0, 105_146), 105_146) / 100_000;
    const vf = clamp(adjust(1, 110_557), 110_557) / 100_000;
    return { d: around(w, h, w / 2, (h / 2) * vf, (w / 2) * hf, (h / 2) * vf, 5), text: rect(w / 5, h / 4, (w * 3) / 5, (h * 3) / 4) };
  },
  // adj: how far in the ends of the flat edges are; vf: how far from the middle those edges are.
  hexagon: (w, h, adjust) => {
    const x = part(Math.min(w, h), adjust(0, 25_000), w / 2);
    const half = Math.min((h / 2) * (clamp(adjust(1, 115_470), 115_470) / 100_000) * Math.sin(Math.PI / 3), h / 2);
    const [top, bottom] = [h / 2 - half, h / 2 + half];
    return {
      d: polygon([[0, h / 2], [x, top], [w - x, top], [w, h / 2], [w - x, bottom], [x, bottom]]),
      text: rect(x, h / 2 - half / 2, w - 2 * x, half),
    };
  },
  // adj: the length of the cut off each corner.
  octagon: (w, h, adjust) => {
    const c = part(Math.min(w, h), adjust(0, 29_289), Math.min(w, h) / 2);
    return {
      d: polygon([[0, c], [c, 0], [w - c, 0], [w, c], [w, h - c], [w - c, h], [c, h], [0, h - c]]),
      text: rect(c / 2, c / 2, w - c, h - c),
    };
  },
  // adj of a star: the inner points, a share of the way out to the outer ones.
  star4: star(4, 12_500),
  star5: star(5, 19_098, [1, 105_146], [2, 110_557]),
  star6: star(6, 28_868, [1, 115_470]),
  star8: star(8, 37_500),
  rightArrow: arrow(1, false, (point) => point),
  leftArrow: arrow(1, false, ([x, y], w) => [w - x, y]),
  upArrow: arrow(1, true, ([x, y], _, h) => [y, h - x]),
  downArrow: arrow(1, true, ([x, y]) => [y, x]),
  leftRightArrow: arrow(2, false, (point) => point),
  upDownArrow: arrow(2, true, ([x, y]) => [y, x]),
  // adj: the length of the point, a share of the shorter side.
  homePlate: pointed(false),
  chevron: pointed(true),
  // adj: how far in from each side the arms start, a share of the shorter side.
  plus: (w, h, adjust) => {
    const c = part(Math.min(w, h), adjust(0, 25_000), Math.min(w, h) / 2);
    return {
      d: polygon([
        [c, 0], [w - c, 0], [w - c, c], [w, c], [w, h - c], [w - c, h - c],
        [w - c, h], [c, h], [c, h - c], [0, h - c], [0, c], [c, c],
      ]),
      text: rect(0, c, w, h - 2 * c),
    };
  },
  // adj: the depth, a share of the shorter side. Front, top and side, all clockwise.
  cube: (w, h, adjust) => {
    const d = part(Math.min(w, h), adjust(0, 25_000), Math.min(w, h));
    const faces: Point[][] = [
      [[0, d], [w - d, d], [w - d, h], [0, h]],
      [[0, d], [d, 0], [w, 0], [w - d, d]],
      [[w - d, d], [w, 0], [w, h - d], [w - d, h]],
    ];
    return { d: faces.map(polygon).join(' '), text: rect(0, d, w - d, h - d) };
  },
};
