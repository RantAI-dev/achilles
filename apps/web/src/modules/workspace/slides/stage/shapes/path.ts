export type Point = readonly [number, number];
export type Rect = readonly [x: number, y: number, w: number, h: number];
export interface ShapePath {
  d: string;
  /** Where it differs from the outline: what a fill covers. */
  fill?: string;
  text: Rect;
}
/** The adjust value at this place, or the standard's own. */
export type Adjust = (place: number, standard: number) => number;
export type Shape = (w: number, h: number, adjust: Adjust) => ShapePath;

export const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), max);
/** A share of a length, no longer than `max`. Working in lengths, so a box of no size divides nothing. */
export const part = (length: number, share: number, max: number) => clamp((length * share) / 100_000, max);

/** Finer than a style needs: a thin ellipse's arc moves far for a small error at its ends. */
const fine = (value: number) => Math.round(value * 10_000) / 10_000 || 0;
export const at = (x: number, y: number) => `${fine(x)} ${fine(y)}`;
export const line = (points: readonly Point[]) => points.map(([x, y], i) => `${i ? 'L' : 'M'} ${at(x, y)}`).join(' ');
export const polygon = (points: readonly Point[]) => `${line(points)} Z`;

/** A rectangle of at least no size. */
export const rect = (x: number, y: number, w: number, h: number): Rect => [x, y, Math.max(w, 0), Math.max(h, 0)];

export const corner = (rx: number, ry: number, x: number, y: number, clockwise = true) =>
  `A ${at(rx, ry)} 0 0 ${clockwise ? 1 : 0} ${at(x, y)}`;

/**
 * The point where the ray at `degrees`, clockwise from three o'clock, meets the ellipse. The angle is
 * that of the ray as seen, not the parameter of the ellipse.
 */
export function onEllipse(cx: number, cy: number, rx: number, ry: number, degrees: number): Point {
  const ray = (degrees * Math.PI) / 180;
  const t = Math.atan2(rx * Math.sin(ray), ry * Math.cos(ray));
  return [cx + rx * Math.cos(t), cy + ry * Math.sin(t)];
}

/**
 * The arc from one ray to another, in pieces of a quarter of the ellipse at most: near half of it,
 * an arc is not fixed by its ends. A negative sweep runs anticlockwise.
 */
export function arcs(cx: number, cy: number, rx: number, ry: number, from: number, sweep: number): string {
  const parameter = (degrees: number) => {
    const ray = (degrees * Math.PI) / 180;
    return (Math.atan2(rx * Math.sin(ray), ry * Math.cos(ray)) * 180) / Math.PI;
  };
  const start = parameter(from);
  const turned = parameter(from + sweep) - start;
  // The two measures are never half a turn apart, which says how many full turns to add.
  const across = turned + 360 * Math.round((sweep - turned) / 360);
  const steps = Math.ceil(Math.abs(across) / 90 - 1e-9);
  return Array.from({ length: steps }, (_, i) => {
    const t = ((start + Math.sign(across) * Math.min((i + 1) * 90, Math.abs(across))) * Math.PI) / 180;
    return corner(rx, ry, cx + rx * Math.cos(t), cy + ry * Math.sin(t), sweep > 0);
  }).join(' ');
}

/** How far a corner's arc stays inside its corner, as a share of the radius. */
export const INSET = 1 - Math.SQRT1_2;
