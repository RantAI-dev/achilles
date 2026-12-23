import { round } from '../units';

export type Rect = readonly [x: number, y: number, w: number, h: number];
export interface ShapePath {
  d: string;
  text: Rect;
}

function ellipse(w: number, h: number): ShapePath {
  const [rx, ry] = [round(w / 2), round(h / 2)];
  const to = (x: number, y: number) => `A ${rx} ${ry} 0 0 1 ${round(x)} ${round(y)}`;
  const inset = 1 - Math.SQRT1_2;
  return {
    d: `M ${round(w)} ${ry} ${to(w / 2, h)} ${to(0, h / 2)} ${to(w / 2, 0)} ${to(w, h / 2)} Z`,
    text: [rx * inset, ry * inset, w - 2 * rx * inset, h - 2 * ry * inset],
  };
}

export function shapePath(geom: string, w: number, h: number, _adjust: readonly number[] | null): ShapePath {
  if (geom === 'ellipse') return ellipse(w, h);
  return { d: `M 0 0 L ${round(w)} 0 L ${round(w)} ${round(h)} L 0 ${round(h)} Z`, text: [0, 0, w, h] };
}
