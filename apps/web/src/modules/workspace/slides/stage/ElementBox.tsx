import { memo } from 'react';
import type { SlideElement } from '../deck';
import { ImageView } from './ImageView';
import { boxLabel } from './labels';
import { LineView } from './LineView';
import { picturesOf, sameSources, type PictureSource, type SourceOf } from './pictures';
import { promptFor } from './prompts';
import { anchorProps, type LiveLinks } from './RunLink';
import { ShapeView } from './ShapeView';
import { TableView } from './TableView';
import type { Written } from './TextBody';
import { degrees, px, round } from './units';

interface Props {
  /** Of the page, for the slide number in its text. */
  number: number | null;
  live: LiveLinks;
  element: SlideElement;
  prompts: boolean;
  /** One for each of `picturesOf(element)`, in its order. */
  sources: readonly PictureSource[];
}

function content(element: SlideElement, w: number, h: number, sourceOf: SourceOf, written: Written, prompt: string | null) {
  // ShapeBox has two kinds, which narrowing only takes out when it is the last one left.
  if (element.kind === 'table') return <TableView element={element} sourceOf={sourceOf} {...written} />;
  if (element.kind === 'image') return <ImageView element={element} w={w} h={h} sourceOf={sourceOf} live={written.live} />;
  if (element.kind === 'line') return <LineView element={element} w={w} h={h} />;
  return <ShapeView element={element} w={w} h={h} sourceOf={sourceOf} prompt={prompt} {...written} />;
}

function role(element: SlideElement, linked: boolean): 'img' | 'group' | undefined {
  if (element.kind === 'table') return undefined;
  // A link inside an image role would be out of reach.
  if (linked) return 'group';
  // A picture, a line and a bare shape are one drawing; a box with words keeps them readable.
  return 'text' in element && !element.text.empty ? 'group' : 'img';
}

function Box({ element, sources, number, live, prompts }: Props) {
  const pictures = picturesOf(element);
  const sourceOf: SourceOf = (picture) => (picture ? (sources[pictures.indexOf(picture)] ?? 'loading') : 'failed');
  const [x, y, w, h] = element.frame.map((value) => round(px(value)));
  const prompt = prompts ? promptFor(element) : null;
  // A prompt is words to read, though the box holds none.
  const linked = 'link' in element && anchorProps(element.link, live) !== null;
  const named = prompt ? 'group' : role(element, linked);
  return (
    <div
      data-box={element.id}
      role={named}
      // The link over a linked box carries the name, which would otherwise be read twice.
      aria-label={named && !linked ? boxLabel(element) : undefined}
      style={{
        position: 'absolute',
        left: x,
        top: y,
        width: w,
        height: h,
        transform: element.rot ? `rotate(${round(degrees(element.rot))}deg)` : undefined,
      }}
    >
      {content(element, w, h, sourceOf, { number, live }, prompt)}
      {prompt && (
        <div data-prompt="" className="pointer-events-none absolute inset-0 flex items-center justify-center border border-dashed border-muted-foreground/60 text-muted-foreground">
          {/* A picture has no text of its own to stand in. */}
          {element.kind === 'image' && <span>{prompt}</span>}
        </div>
      )}
    </div>
  );
}

export const ElementBox = memo(
  Box,
  (a, b) =>
    a.element === b.element && a.number === b.number && a.live === b.live && a.prompts === b.prompts && sameSources(a.sources, b.sources),
);
