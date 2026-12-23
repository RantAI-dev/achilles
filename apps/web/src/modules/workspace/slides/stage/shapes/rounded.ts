import { arcs, at, corner, INSET, onEllipse, part, rect, type Rect, type Shape, type ShapePath } from './path';

/** A rectangle from its top left, clockwise, with a radius for each corner. */
export function roundedRect(w: number, h: number, tl: number, tr: number, br: number, bl: number): string {
  return [
    `M ${at(tl, 0)} L ${at(w - tr, 0)}`,
    tr && corner(tr, tr, w, tr),
    `L ${at(w, h - br)}`,
    br && corner(br, br, w - br, h),
    `L ${at(bl, h)}`,
    bl && corner(bl, bl, 0, h - bl),
    `L ${at(0, tl)}`,
    tl && corner(tl, tl, tl, 0),
    'Z',
  ]
    .filter(Boolean)
    .join(' ');
}

const oval = (cx: number, cy: number, rx: number, ry: number, sweep = 360) =>
  `M ${at(cx + rx, cy)} ${arcs(cx, cy, rx, ry, 0, sweep)} Z`;

const inOval = (cx: number, cy: number, rx: number, ry: number): Rect =>
  rect(cx - rx * Math.SQRT1_2, cy - ry * Math.SQRT1_2, rx * Math.SQRT2, ry * Math.SQRT2);

const ellipse: Shape = (w, h) => ({ d: oval(w / 2, h / 2, w / 2, h / 2), text: inOval(w / 2, h / 2, w / 2, h / 2) });

/** An angle of the deck, in degrees from 0 up to a full turn. */
const turnOf = (angle: number) => (((angle / 60_000) % 360) + 360) % 360;

/** From the start angle clockwise to the end angle; the same angle twice is a full turn. */
function span(start: number, end: number): [from: number, sweep: number] {
  const from = turnOf(start);
  return [from, (turnOf(end) - from + 360) % 360 || 360];
}

/** adj, one for the top pair and one for the bottom pair: a corner's radius, a share of the shorter side. */
function corners(standards: [number, number], places: (top: number, bottom: number) => [number, number, number, number]): Shape {
  return (w, h, adjust): ShapePath => {
    const short = Math.min(w, h);
    const radius = (place: number) => part(short, adjust(place, standards[place]), short / 2);
    const [tl, tr, br, bl] = places(radius(0), standards.length > 1 ? radius(1) : 0);
    const [left, top, right, bottom] = [Math.max(tl, bl), Math.max(tl, tr), Math.max(tr, br), Math.max(bl, br)].map((r) => r * INSET);
    return { d: roundedRect(w, h, tl, tr, br, bl), text: rect(left, top, w - left - right, h - top - bottom) };
  };
}

export const ROUNDED: Record<string, Shape> = {
  ellipse,
  flowChartConnector: ellipse,
  roundRect: corners([16_667, 16_667], (r) => [r, r, r, r]),
  round1Rect: corners([16_667, 16_667], (r) => [0, r, 0, 0]),
  round2SameRect: corners([16_667, 0], (top, bottom) => [top, top, bottom, bottom]),
  // adj: the thickness of the ring, a share of the shorter side. The hole runs the other way round.
  donut: (w, h, adjust) => {
    const t = part(Math.min(w, h), adjust(0, 25_000), Math.min(w, h) / 2);
    const [cx, cy, rx, ry] = [w / 2, h / 2, Math.max(w / 2 - t, 0), Math.max(h / 2 - t, 0)];
    return { d: `${oval(cx, cy, w / 2, h / 2)} ${oval(cx, cy, rx, ry, -360)}`, text: inOval(cx, cy, rx, ry) };
  },
  // adj1, adj2: the angles the wedge starts and ends at, clockwise from three o'clock.
  pie: (w, h, adjust) => {
    const [cx, cy, rx, ry] = [w / 2, h / 2, w / 2, h / 2];
    const [from, sweep] = span(adjust(0, 0), adjust(1, 16_200_000));
    return {
      d: `M ${at(cx, cy)} L ${at(...onEllipse(cx, cy, rx, ry, from))} ${arcs(cx, cy, rx, ry, from, sweep)} Z`,
      text: inOval(cx, cy, rx, ry),
    };
  },
  arc: (w, h, adjust) => {
    const [cx, cy, rx, ry] = [w / 2, h / 2, w / 2, h / 2];
    const [from, sweep] = span(adjust(0, 16_200_000), adjust(1, 0));
    const start = at(...onEllipse(cx, cy, rx, ry, from));
    const curve = arcs(cx, cy, rx, ry, from, sweep);
    return { d: `M ${start} ${curve}`, fill: `M ${at(cx, cy)} L ${start} ${curve} Z`, text: inOval(cx, cy, rx, ry) };
  },
  // adj1, adj2: its two angles; adj3: the thickness of the band, a share of the shorter side.
  blockArc: (w, h, adjust) => {
    const [cx, cy, rx, ry] = [w / 2, h / 2, w / 2, h / 2];
    const t = part(Math.min(w, h), adjust(2, 25_000), Math.min(w, h) / 2);
    const [from, sweep] = span(adjust(0, 10_800_000), adjust(1, 0));
    const [irx, iry] = [Math.max(rx - t, 0), Math.max(ry - t, 0)];
    return {
      d: [
        `M ${at(...onEllipse(cx, cy, rx, ry, from))}`,
        arcs(cx, cy, rx, ry, from, sweep),
        `L ${at(...onEllipse(cx, cy, irx, iry, from + sweep))}`,
        arcs(cx, cy, irx, iry, from + sweep, -sweep),
        'Z',
      ].join(' '),
      text: inOval(cx, cy, irx, iry),
    };
  },
  // The ends are half ellipses 3475 of 21600 wide, the proportion of the flow chart symbol.
  flowChartTerminator: (w, h) => {
    const [rx, ry] = [(w * 3475) / 21_600, h / 2];
    return {
      d: `M ${at(rx, 0)} L ${at(w - rx, 0)} ${corner(rx, ry, w - rx, h)} L ${at(rx, h)} ${corner(rx, ry, rx, 0)} Z`,
      text: rect(rx * 0.3, h * 0.15, w - rx * 0.6, h * 0.7),
    };
  },
  // adj: the height of the top ellipse, a share of the shorter side.
  can: (w, h, adjust) => {
    const ry = part(Math.min(w, h), adjust(0, 25_000), h / 2) / 2;
    const rx = w / 2;
    const body = `M ${at(0, ry)} ${arcs(rx, ry, rx, ry, 180, 180)} L ${at(w, h - ry)} ${arcs(rx, h - ry, rx, ry, 0, 180)} Z`;
    // The near half of the rim, turning as the body does, so the fill keeps no hole.
    const rim = `M ${at(w, ry)} ${arcs(rx, ry, rx, ry, 0, 180)}`;
    return { d: `${body} ${rim}`, text: rect(0, 2 * ry, w, h - 3 * ry) };
  },
};
