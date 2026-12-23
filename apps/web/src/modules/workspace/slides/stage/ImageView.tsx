import { useState } from 'react';
import type { ImageBox } from '../deck';
import { Canvas, mirror, strokeProps } from './Drawing';
import { boxLabel } from './labels';
import { QUIET, useSvgId } from './paint';
import type { SourceOf } from './pictures';
import { anchorProps, type LiveLinks } from './RunLink';
import { shapePath } from './shapes/shapePath';
import { ratio, round } from './units';

interface Props {
  element: ImageBox;
  w: number;
  h: number;
  sourceOf: SourceOf;
  live: LiveLinks;
}

/** Where the whole picture lies so that the frame shows what the crop leaves of it. */
function placed(crop: ImageBox['crop'], w: number, h: number) {
  const [left, top, right, bottom] = crop.map(ratio);
  const [across, down] = [1 - left - right, 1 - top - bottom];
  if (across <= 0 || down <= 0) return null;
  const [width, height] = [w / across, h / down];
  return { x: round(-left * width), y: round(-top * height), width: round(width), height: round(height) };
}

export function ImageView({ element, w, h, sourceOf, live }: Props) {
  const clip = useSvgId();
  const [broken, setBroken] = useState<string | null>(null);
  const source = sourceOf(element.image);
  const url = typeof source === 'string' || source.url === broken ? null : source.url;
  const outline = shapePath(element.geom, w, h, element.adjust);
  const { d } = outline;
  const covered = outline.fill ?? d;
  const at = placed(element.crop, w, h);
  const anchor = anchorProps(element.link, live);
  return (
    <>
      <Canvas w={w} h={h} style={mirror(w, h, element.flipH, element.flipV)}>
        {url === null ? (
          <path d={covered} {...QUIET} />
        ) : (
          at && (
            <>
              <defs>
                <clipPath id={clip}>
                  <path d={covered} data-clip="" />
                </clipPath>
              </defs>
              <image
                href={url}
                {...at}
                preserveAspectRatio="none"
                clipPath={`url(#${clip})`}
                opacity={element.alpha < 100_000 ? ratio(element.alpha) : undefined}
                onError={() => setBroken(url)}
              />
            </>
          )
        )}
        {element.stroke.type !== 'none' && <path d={d} fill="none" {...strokeProps(element.stroke)} />}
      </Canvas>
      {anchor && <a {...anchor} aria-label={boxLabel(element)} style={{ position: 'absolute', inset: 0 }} />}
    </>
  );
}
