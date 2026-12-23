import { useCallback, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import type { Page } from '../deck';
import { Background } from './Background';
import { ElementBox } from './ElementBox';
import { pageLabel } from './labels';
import { picturesOf, type ImageUrl } from './pictures';
import type { LiveLinks } from './RunLink';
import { px, round } from './units';

export interface StageProps {
  page: Page;
  scale: number;
  imageUrl: ImageUrl;
  /** Drawn in page pixels above the boxes: `layer` first, then `peersLayer`. */
  layer?: ReactNode;
  peersLayer?: ReactNode;
  prompts?: boolean;
  overflow?: 'show';
  links?: 'live';
  onPage?: (id: string) => void;
}

/** The same object from render to render, whatever function the caller passes, so no box renders for it. */
function useLiveLinks(links: StageProps['links'], onPage: StageProps['onPage']): LiveLinks {
  const latest = useRef(onPage);
  useLayoutEffect(() => {
    latest.current = onPage;
  });
  const open = useCallback((id: string) => latest.current?.(id), []);
  const opens = !!onPage;
  return useMemo(() => (links === 'live' ? { onPage: opens ? open : undefined } : null), [links, opens, open]);
}

export function Stage({ page, scale, imageUrl, layer, peersLayer, prompts, overflow, links, onPage }: StageProps) {
  const live = useLiveLinks(links, onPage);
  const [w, h] = page.size.map((value) => round(px(value)));
  return (
    <div style={{ position: 'relative', width: w * scale, height: h * scale }}>
      <div
        role="group"
        aria-label={pageLabel(page)}
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          width: w,
          height: h,
          transform: `scale(${scale})`,
          transformOrigin: '0 0',
          overflow: overflow === 'show' ? 'visible' : 'hidden',
          // A stage stands in buttons, lists and dialogs; none of their text styles may reach the page.
          textAlign: 'left',
          lineHeight: 'normal',
          letterSpacing: 'normal',
          textTransform: 'none',
          fontStyle: 'normal',
          fontWeight: 400,
          whiteSpace: 'normal',
          direction: 'ltr',
        }}
      >
        <Background fill={page.background} w={w} h={h} source={page.background.type === 'image' && page.background.image ? imageUrl(page.background.image) : 'failed'} />
        {page.elements.map((element) => (
          <ElementBox
            // An id is unique within its own page only, and a slide shows those of its layout and master too.
            key={`${element.from}:${element.id}`}
            element={element}
            sources={picturesOf(element).map((picture) => imageUrl(picture))}
            number={page.number}
            live={live}
            // Only the page's own boxes can be filled here.
            prompts={!!prompts && element.from === page.type}
          />
        ))}
        {layer}
        {peersLayer}
      </div>
    </div>
  );
}
