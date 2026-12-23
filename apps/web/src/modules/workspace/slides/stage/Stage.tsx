import type { ReactNode } from 'react';
import type { Page } from '../deck';
import { ElementBox } from './ElementBox';
import { pageLabel } from './labels';
import { picturesOf, type ImageUrl } from './pictures';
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

export function Stage({ page, scale, imageUrl, layer, peersLayer, overflow }: StageProps) {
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
        {page.elements.map((element) => (
          <ElementBox key={element.id} element={element} sources={picturesOf(element).map(imageUrl)} />
        ))}
        {layer}
        {peersLayer}
      </div>
    </div>
  );
}
