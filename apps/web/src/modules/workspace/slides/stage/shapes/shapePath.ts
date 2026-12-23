/*
 * Our own drawing of the preset shapes, from what each one is. An adjust value is in the order the
 * deck stores it, a share of 100,000 unless it is an angle.
 */
import { ANGULAR } from './angular';
import { DRAWN } from './drawn';
import type { Shape, ShapePath } from './path';
import { ROUNDED } from './rounded';

export type { Rect, ShapePath } from './path';

const SHAPES = new Map<string, Shape>(Object.entries({ ...ANGULAR, ...ROUNDED, ...DRAWN }));

export function shapePath(geom: string, w: number, h: number, adjust: readonly number[] | null): ShapePath {
  const shape = SHAPES.get(geom) ?? ANGULAR.rect;
  return shape(w, h, (place, standard) => {
    const value = adjust?.[place];
    return value !== undefined && Number.isFinite(value) ? value : standard;
  });
}
