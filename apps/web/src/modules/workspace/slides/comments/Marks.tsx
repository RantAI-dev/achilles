// The marks over the open slide: how many open threads an object has, and the slide itself.
import type { Page } from '../deck';
import { bounds } from '../edit/geometry';
import { px } from '../stage/units';
import { commentCount, ownOf, type Spot } from './places';

export function Marks({ page, scale, spots, onOpen }: { page: Page; scale: number; spots: readonly Spot[]; onOpen: (threadId: string) => void }) {
  return spots
    .filter((spot) => spot.pageId === page.id)
    .map((spot) => {
      const element = ownOf(page).find((each) => each.id === spot.elementId);
      const [x, y, w] = element ? bounds(element.frame, element.rot) : [];
      // Outside the corner, clear of the handle that resizes there; the slide's own is above the slide.
      const style = element ? { left: px(x! + w!) * scale + 2, top: px(y!) * scale - 32 } : { right: 0, top: -20 };
      return (
        <button
          key={spot.elementId ?? ''}
          type="button"
          data-comment-mark=""
          aria-label={`${commentCount(spot.count)} on ${spot.where}`}
          style={style}
          onClick={() => onOpen(spot.threadId)}
          className="absolute z-10 flex h-4.5 min-w-4.5 cursor-pointer items-center justify-center rounded-full bg-primary px-1 text-xs font-semibold text-primary-foreground shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {spot.count}
        </button>
      );
    });
}
