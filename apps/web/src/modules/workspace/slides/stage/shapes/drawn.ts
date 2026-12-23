import { at, clamp, corner, INSET, line, part, rect, type Point, type Shape } from './path';
import { roundedRect } from './rounded';

const curve = (...points: Point[]) => `C ${points.map(([x, y]) => at(x, y)).join(' ')}`;

const heart: Shape = (w, h) => ({
  d: [
    `M ${at(w / 2, h / 4)}`,
    curve([(w * 5) / 8, 0], [w, 0], [w, h / 3]),
    curve([w, (h * 2) / 3], [(w * 5) / 8, (h * 5) / 6], [w / 2, h]),
    curve([(w * 3) / 8, (h * 5) / 6], [0, (h * 2) / 3], [0, h / 3]),
    curve([0, 0], [(w * 3) / 8, 0], [w / 2, h / 4]),
    'Z',
  ].join(' '),
  text: rect(w / 5, h / 5, (w * 3) / 5, (h * 2) / 5),
});

/** Eight bumps: from point to point of a smaller ellipse, pulled out as far as the box lets them. */
const cloud: Shape = (w, h) => {
  const on = (i: number, reach: number): Point => {
    const turn = (i * Math.PI) / 4;
    return [clamp(w / 2 + (w / 2) * reach * Math.cos(turn), w), clamp(h / 2 + (h / 2) * reach * Math.sin(turn), h)];
  };
  const bumps = Array.from({ length: 8 }, (_, i) => curve(on(i, 1.2), on(i + 1, 1.2), on(i + 1, 0.8)));
  return { d: `M ${at(...on(0, 0.8))} ${bumps.join(' ')} Z`, text: rect(w / 5, h / 5, (w * 3) / 5, (h * 3) / 5) };
};

/** adj1, adj2: the tip, away from the middle by these shares of the width and the height. */
const tipOf = (w: number, h: number, across: number, down: number): Point => [w / 2 + (w * across) / 100_000, h / 2 + (h * down) / 100_000];

/**
 * A box with a wedge to the tip. It leaves the side the tip is beyond, from the half of that side the
 * tip is nearer to, over 3 twelfths of it.
 */
function callout(w: number, h: number, r: number, across: number, down: number): string {
  const tip = tipOf(w, h, across, down);
  const upright = Math.abs(down) >= Math.abs(across);
  const side = upright ? (down < 0 ? 'top' : 'bottom') : across < 0 ? 'left' : 'right';
  const length = upright ? w : h;
  const near = (upright ? across : down) < 0;
  const [a, b] = (near ? [2, 5] : [7, 10]).map((twelfths) => Math.min(Math.max((length * twelfths) / 12, r), length - r));
  const wedge = (at: typeof side, from: Point, to: Point) => (side === at ? `${line([from, tip, to]).replace('M', 'L')} ` : '');
  const turn = (x: number, y: number) => (r ? `${corner(r, r, x, y)} ` : '');
  return (
    `M ${at(r, 0)} ${wedge('top', [a, 0], [b, 0])}L ${at(w - r, 0)} ${turn(w, r)}` +
    `${wedge('right', [w, a], [w, b])}L ${at(w, h - r)} ${turn(w - r, h)}` +
    `${wedge('bottom', [b, h], [a, h])}L ${at(r, h)} ${turn(0, h - r)}` +
    `${wedge('left', [0, b], [0, a])}${r ? `L ${at(0, r)} ${turn(r, 0)}` : ''}Z`
  );
}

/** A side of a shape that opens to the right, or its mirror image. */
const sided = (w: number, mirrored: boolean) => ({
  x: (value: number) => (mirrored ? w - value : value),
  clockwise: (value: boolean) => value !== mirrored,
});

/** adj: the height of the curve at each end, a share of the shorter side. */
function bracket(mirrored: boolean): Shape {
  return (w, h, adjust) => {
    const c = part(Math.min(w, h), adjust(0, 8_333), h / 2);
    const { x, clockwise } = sided(w, mirrored);
    const turn = (toX: number, toY: number) => corner(w, c, x(toX), toY, clockwise(true));
    return {
      d: `M ${at(x(w), h)} ${turn(0, h - c)} L ${at(x(0), c)} ${turn(w, 0)}`,
      text: rect(0, c * INSET, w, h - 2 * c * INSET),
    };
  };
}

/** adj1: the height of each curve, a share of the shorter side; adj2: where the middle point is, down the height. */
function brace(mirrored: boolean): Shape {
  return (w, h, adjust) => {
    const middle = part(h, adjust(1, 50_000), h);
    const c = part(Math.min(w, h), adjust(0, 8_333), Math.min(middle, h - middle) / 2);
    const { x, clockwise } = sided(w, mirrored);
    const turn = (toX: number, toY: number, way: boolean) => corner(w / 2, c, x(toX), toY, clockwise(way));
    return {
      d: [
        `M ${at(x(w), h)}`,
        turn(w / 2, h - c, true),
        `L ${at(x(w / 2), middle + c)}`,
        turn(0, middle, false),
        turn(w / 2, middle - c, false),
        `L ${at(x(w / 2), c)}`,
        turn(w, 0, true),
      ].join(' '),
      text: rect(mirrored ? 0 : w / 2, 0, w / 2, h),
    };
  };
}

export const DRAWN: Record<string, Shape> = {
  heart,
  cloud,
  wedgeRectCallout: (w, h, adjust) => ({
    d: callout(w, h, 0, adjust(0, -20_833), adjust(1, 62_500)),
    text: rect(0, 0, w, h),
  }),
  // adj3: the radius of the corners, a share of the shorter side.
  wedgeRoundRectCallout: (w, h, adjust) => {
    const r = part(Math.min(w, h), adjust(2, 16_667), Math.min(w, h) / 2);
    return { d: callout(w, h, r, adjust(0, -20_833), adjust(1, 62_500)), text: rect(r * INSET, r * INSET, w - 2 * r * INSET, h - 2 * r * INSET) };
  },
  // The wedge spans 11 degrees of the ellipse to each side of the way to the tip.
  wedgeEllipseCallout: (w, h, adjust) => {
    const [across, down] = [adjust(0, -20_833), adjust(1, 62_500)];
    const [rx, ry] = [w / 2, h / 2];
    // The way to the tip as a parameter of the ellipse, on which the base is set.
    const t = Math.atan2(down, across);
    const on = (by: number): Point => {
      const turn = t + (by * Math.PI) / 180;
      return [rx + rx * Math.cos(turn), ry + ry * Math.sin(turn)];
    };
    return {
      d: `M ${at(...tipOf(w, h, across, down))} L ${at(...on(11))} A ${at(rx, ry)} 0 1 1 ${at(...on(-11))} Z`,
      text: rect(rx * INSET, ry * INSET, w - 2 * rx * INSET, h - 2 * ry * INSET),
    };
  },
  leftBracket: bracket(false),
  rightBracket: bracket(true),
  leftBrace: brace(false),
  rightBrace: brace(true),
  // adj: the radius of the corners, a share of the shorter side.
  bracketPair: (w, h, adjust) => {
    const r = part(Math.min(w, h), adjust(0, 16_667), Math.min(w, h) / 2);
    const left = `M ${at(r, h)} ${corner(r, r, 0, h - r)} L ${at(0, r)} ${corner(r, r, r, 0)}`;
    const right = `M ${at(w - r, 0)} ${corner(r, r, w, r)} L ${at(w, h - r)} ${corner(r, r, w - r, h)}`;
    return {
      d: `${left} ${right}`,
      fill: roundedRect(w, h, r, r, r, r),
      text: rect(r * INSET, r * INSET, w - 2 * r * INSET, h - 2 * r * INSET),
    };
  },
  // Its lower edge is a wave within the lowest fifth.
  flowChartDocument: (w, h) => ({
    d: [
      `M 0 0 L ${at(w, 0)} L ${at(w, h * 0.8)}`,
      curve([w * 0.75, h * 0.8], [w * 0.6, h * 0.8], [w / 2, h * 0.9]),
      curve([w * 0.35, h], [w * 0.15, h], [0, h * 0.9]),
      'Z',
    ].join(' '),
    text: rect(0, 0, w, h * 0.8),
  }),
};
