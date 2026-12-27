/* One slide as large as the space allows, in its middle. */
import { cn } from '../../../../lib/cn';
import type { Page } from '../deck';
import type { ImageUrl } from '../stage/pictures';
import { Stage } from '../stage/Stage';
import { px } from '../stage/units';

export const fit = (page: Page, width: number, height: number) => Math.max(0, Math.min(width / px(page.size[0]), height / px(page.size[1])));

/** Drawn over the slide: its page has a transform, and is painted over an outline of the box around it. */
const EDGE = '[&>*]:after:pointer-events-none [&>*]:after:absolute [&>*]:after:inset-0 [&>*]:after:border [&>*]:after:border-border';

export function SlideView({ page, width, height, imageUrl, onPage, edge }: { page: Page; width: number; height: number; imageUrl: ImageUrl; onPage?: (id: string) => void; edge?: boolean }) {
  return (
    <div
      className={cn('flex items-center justify-center overflow-hidden', edge && EDGE)}
      style={{ width, height }}
    >
      <Stage page={page} scale={fit(page, width, height)} imageUrl={imageUrl} links={onPage ? 'live' : undefined} onPage={onPage} />
    </div>
  );
}
