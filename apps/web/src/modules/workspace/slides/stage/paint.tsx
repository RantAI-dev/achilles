import { useId } from 'react';
import type { Color, Fill } from '../deck';
import type { SourceOf } from './pictures';
import { ratio, round } from './units';

/** An id of this drawing alone: the same page is on screen several times. */
export function useSvgId(): string {
  return `paint-${useId().replace(/[^\w-]/g, '')}`;
}

const opacity = (color: Color) => (color.alpha < 100_000 ? ratio(color.alpha) : undefined);

/** The line of a gradient runs through the middle and reaches as far as the box does, seen along it. */
function gradientEnds(angle: number, w: number, h: number) {
  const turn = (angle / 60_000) * (Math.PI / 180);
  const [dx, dy] = [Math.cos(turn), Math.sin(turn)];
  const half = (Math.abs(w * dx) + Math.abs(h * dy)) / 2;
  return {
    x1: round(w / 2 - dx * half),
    y1: round(h / 2 - dy * half),
    x2: round(w / 2 + dx * half),
    y2: round(h / 2 + dy * half),
  };
}

interface Painted {
  defs?: React.ReactNode;
  props: React.SVGProps<SVGPathElement>;
}

export const QUIET: Painted['props'] = { style: { fill: 'var(--muted)' } };

/** What a path of a `w` by `h` box takes to show this fill. */
export function paint(fill: Fill, id: string, w: number, h: number, sourceOf: SourceOf): Painted {
  if (fill.type === 'none') return { props: { fill: 'none' } };
  if (fill.type === 'solid') return { props: { fill: fill.color.hex, fillOpacity: opacity(fill.color) } };
  if (fill.type === 'gradient') {
    return {
      defs: (
        <linearGradient id={id} gradientUnits="userSpaceOnUse" {...gradientEnds(fill.angle, w, h)}>
          {fill.stops.map(([place, color], i) => (
            <stop key={i} offset={ratio(place)} stopColor={color.hex} stopOpacity={opacity(color)} />
          ))}
        </linearGradient>
      ),
      props: { fill: `url(#${id})` },
    };
  }
  const source = sourceOf(fill.image);
  if (!fill.image || typeof source === 'string') return { props: QUIET };
  const tile = fill.mode === 'tile';
  const width = Math.max(round(tile ? fill.image.width : w), 1);
  const height = Math.max(round(tile ? fill.image.height : h), 1);
  return {
    defs: (
      <pattern id={id} patternUnits="userSpaceOnUse" width={width} height={height}>
        <image
          href={source.url}
          width={width}
          height={height}
          preserveAspectRatio={fill.mode === 'cover' ? 'xMidYMid slice' : 'none'}
          opacity={fill.alpha < 100_000 ? ratio(fill.alpha) : undefined}
        />
      </pattern>
    ),
    props: { fill: `url(#${id})` },
  };
}
