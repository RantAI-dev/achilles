import type { CSSProperties } from 'react';
import type { Fill, Stroke } from '../deck';
import { paint, useSvgId } from './paint';
import type { SourceOf } from './pictures';
import { px, ratio, round } from './units';

/** Dash and gap lengths in line widths. */
const DASHES = { dash: [4, 3], dot: [1, 3], dashDot: [4, 3, 1, 3], longDash: [8, 3] } as const;

export function strokeProps(stroke: Stroke) {
  if (stroke.type === 'none') return { stroke: 'none' };
  const width = round(px(stroke.width));
  const unit = width || 1;
  return {
    stroke: stroke.color.hex,
    strokeOpacity: stroke.color.alpha < 100_000 ? ratio(stroke.color.alpha) : undefined,
    strokeWidth: unit,
    vectorEffect: width ? undefined : ('non-scaling-stroke' as const),
    strokeDasharray: stroke.dash === 'solid' ? undefined : DASHES[stroke.dash].map((n) => round(n * unit)).join(' '),
  };
}

/** A box's drawing is mirrored about the middle of the box; its text is not. */
export const mirror = (w: number, h: number, flipH: boolean, flipV: boolean): CSSProperties =>
  flipH || flipV
    ? { transform: `scale(${flipH ? -1 : 1}, ${flipV ? -1 : 1})`, transformOrigin: `${round(w / 2)}px ${round(h / 2)}px` }
    : {};

export function Canvas({ w, h, style, children }: { w: number; h: number; style?: CSSProperties; children: React.ReactNode }) {
  return (
    // An SVG of no width or height is not drawn at all, and a flat line has one of them.
    <svg
      aria-hidden="true"
      width={Math.max(w, 1)}
      height={Math.max(h, 1)}
      style={{ position: 'absolute', left: 0, top: 0, overflow: 'visible', ...style }}
    >
      {children}
    </svg>
  );
}

interface DrawingProps {
  d: string;
  /** What the fill covers, where that is not the outline. */
  fillD?: string;
  fill: Fill;
  stroke: Stroke;
  w: number;
  h: number;
  sourceOf: SourceOf;
  style?: CSSProperties;
}

export function Drawing({ d, fillD, fill, stroke, w, h, sourceOf, style }: DrawingProps) {
  const { defs, props } = paint(fill, useSvgId(), w, h, sourceOf);
  return (
    <Canvas w={w} h={h} style={style}>
      {defs && <defs>{defs}</defs>}
      {fillD === undefined ? (
        <path d={d} {...props} {...strokeProps(stroke)} />
      ) : (
        <>
          <path d={fillD} {...props} stroke="none" />
          <path d={d} fill="none" {...strokeProps(stroke)} />
        </>
      )}
    </Canvas>
  );
}
