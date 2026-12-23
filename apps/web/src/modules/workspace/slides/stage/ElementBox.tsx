import { memo } from 'react';
import type { SlideElement } from '../deck';
import { boxLabel } from './labels';
import { sameSources, type PictureSource } from './pictures';
import type { LiveLinks } from './RunLink';
import { ShapeView } from './ShapeView';
import { degrees, px, round } from './units';

interface Props {
  /** Of the page, for the slide number in its text. */
  number: number | null;
  live: LiveLinks;
  element: SlideElement;
  /** One for each of `picturesOf(element)`, in its order. */
  sources: readonly PictureSource[];
}

function content(element: SlideElement, w: number, h: number, number: number | null, live: LiveLinks) {
  if (element.kind === 'text' || element.kind === 'shape') {
    return <ShapeView element={element} w={w} h={h} number={number} live={live} />;
  }
  return null;
}

function role(element: SlideElement, live: LiveLinks): 'img' | 'group' | undefined {
  if (element.kind === 'table') return undefined;
  // A link inside an image role would be out of reach.
  if (live && 'link' in element && element.link) return 'group';
  // A picture, a line and a bare shape are one drawing; a box with words keeps them readable.
  return 'text' in element && !element.text.empty ? 'group' : 'img';
}

function Box({ element, number, live }: Props) {
  const [x, y, w, h] = element.frame.map((value) => round(px(value)));
  const named = role(element, live);
  return (
    <div
      data-box={element.id}
      role={named}
      aria-label={named ? boxLabel(element) : undefined}
      style={{
        position: 'absolute',
        left: x,
        top: y,
        width: w,
        height: h,
        transform: element.rot ? `rotate(${round(degrees(element.rot))}deg)` : undefined,
      }}
    >
      {content(element, w, h, number, live)}
    </div>
  );
}

export const ElementBox = memo(
  Box,
  (a, b) => a.element === b.element && a.number === b.number && a.live === b.live && sameSources(a.sources, b.sources),
);
