import { memo } from 'react';
import type { Fill } from '../deck';
import { Drawing } from './Drawing';
import { sameSources, type PictureSource } from './pictures';

interface Props {
  fill: Fill;
  w: number;
  h: number;
  /** Of the picture of a picture fill. */
  source: PictureSource;
}

function Paper({ fill, w, h, source }: Props) {
  if (fill.type === 'none') return null;
  return <Drawing d={`M 0 0 H ${w} V ${h} H 0 Z`} fill={fill} stroke={{ type: 'none' }} w={w} h={h} sourceOf={() => source} />;
}

export const Background = memo(
  Paper,
  (a, b) => a.fill === b.fill && a.w === b.w && a.h === b.h && sameSources([a.source], [b.source]),
);
