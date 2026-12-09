import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Images } from 'lucide-react';
import { Drawer } from 'vaul';
import type { RoomMedia } from '../../api/clients/roomMedia';
import { useRoomMedia } from '../../api/queries/useRoomMedia';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { Dialog, DialogContent } from '../ui/dialog';
import { RoomMediaSlide } from './RoomMediaSlide';
import type { RoomMediaRoom } from './roomMediaRoom';

const NARROW_QUERY = '(max-width: 640px)';
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

export interface RoomMediaGalleryProps {
  room: RoomMediaRoom;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The slide shown first. Default 0. */
  initialIndex?: number;
}

/**
 * The room's photos and videos. A dialog on screens wider than 640 px and a bottom drawer below.
 * Mount it only while it should be open: the slides start at `initialIndex` on each mount.
 */
export function RoomMediaGallery({ room, open, onOpenChange, initialIndex = 0 }: RoomMediaGalleryProps) {
  const narrow = useMediaQuery(NARROW_QUERY);
  const media = useRoomMedia(open ? room.id : null);
  const status = media.isPending ? 'loading' : media.isError ? 'error' : 'ready';
  const subtitle = [room.floor, `${room.capacity} seats`].filter((part) => part.length > 0).join(' · ');
  const body = (
    <GalleryBody
      room={room}
      items={media.data ?? []}
      status={status}
      initialIndex={initialIndex}
    />
  );

  if (!narrow) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent title={room.name} description={subtitle} className="max-w-2xl">
          {body}
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange} direction="bottom">
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-50 bg-black/45" />
        <Drawer.Content className="fixed inset-x-0 bottom-0 z-50 flex max-h-[90vh] flex-col overflow-hidden rounded-t-2xl border-t border-border bg-popover text-popover-foreground shadow-lg outline-none">
          <Drawer.Handle className="mx-auto mt-2.5 mb-1 h-1 w-9 shrink-0 rounded-full bg-muted-foreground/30" />
          <div className="px-4 pb-2">
            <Drawer.Title className="text-base font-semibold text-foreground">{room.name}</Drawer.Title>
            <Drawer.Description className="text-xs text-muted-foreground">{subtitle}</Drawer.Description>
          </div>
          {body}
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}

interface GalleryBodyProps {
  room: RoomMediaRoom;
  items: readonly RoomMedia[];
  status: 'loading' | 'error' | 'ready';
  initialIndex: number;
}

/** The carousel, its buttons and the arrow keys. Swiping on touch uses the browser's scroll-snap. */
function GalleryBody({ room, items, status, initialIndex }: GalleryBodyProps) {
  const [requested, setRequested] = useState(initialIndex);
  const trackRef = useRef<HTMLDivElement>(null);
  const reduceMotion = useMediaQuery(REDUCED_MOTION_QUERY);
  const count = items.length;
  const current = count === 0 ? 0 : Math.min(Math.max(requested, 0), count - 1);

  // Buttons and keys move the index; the track follows it.
  useEffect(() => {
    const track = trackRef.current;
    if (!track || count === 0) return;
    const left = current * track.clientWidth;
    if (Math.abs(track.scrollLeft - left) < 1) return;
    track.scrollTo?.({ left, behavior: reduceMotion ? 'auto' : 'smooth' });
  }, [current, count, reduceMotion]);

  // A swipe moves the index once the track settles on a slide, not during the animation.
  const handleScroll = () => {
    const track = trackRef.current;
    if (!track || track.clientWidth === 0) return;
    const nearest = Math.round(track.scrollLeft / track.clientWidth);
    const settled = Math.abs(track.scrollLeft - nearest * track.clientWidth) <= 1;
    if (settled && nearest !== current && nearest >= 0 && nearest < count) setRequested(nearest);
  };

  // The arrow keys work wherever focus is in the open gallery, including on its close button.
  useEffect(() => {
    if (count < 2) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.isContentEditable || (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      if (event.key === 'ArrowLeft' && current > 0) {
        event.preventDefault();
        setRequested(current - 1);
      } else if (event.key === 'ArrowRight' && current < count - 1) {
        event.preventDefault();
        setRequested(current + 1);
      }
    };
    document.addEventListener('keydown', handleKey, true);
    return () => document.removeEventListener('keydown', handleKey, true);
  }, [current, count]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
      {status === 'loading' && (
        <div role="status" aria-label="Loading photos and videos" className="h-64 animate-pulse rounded-md bg-muted" />
      )}
      {status === 'error' && (
        <p role="alert" className="text-sm text-muted-foreground">
          The photos and videos could not be loaded. Try again later.
        </p>
      )}
      {status === 'ready' && count === 0 && (
        <div className="flex flex-col items-center justify-center gap-2 py-10 text-center">
          <Images className="h-8 w-8 text-muted-foreground/60" aria-hidden="true" />
          <p className="text-sm font-medium text-foreground">No photos or videos yet</p>
          <p className="text-xs text-muted-foreground">An admin can add them from the room settings.</p>
        </div>
      )}
      {status === 'ready' && count > 0 && (
        <>
          <div
            ref={trackRef}
            onScroll={handleScroll}
            aria-label="Photos and videos"
            className="flex h-[min(60vh,520px)] snap-x snap-mandatory overflow-x-auto overscroll-x-contain rounded-md bg-muted/40 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {items.map((item, index) => (
              <div
                key={item.id}
                className="flex h-full w-full shrink-0 snap-center items-center justify-center p-2"
              >
                <RoomMediaSlide
                  room={room}
                  item={item}
                  position={index + 1}
                  count={count}
                  active={index === current}
                  reduceMotion={reduceMotion}
                />
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              aria-label="Previous photo"
              disabled={current === 0}
              onClick={() => setRequested(current - 1)}
              className="inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border bg-background text-foreground transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-40"
            >
              <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            </button>
            <p className="text-sm tabular-nums text-muted-foreground" aria-live="polite">
              {current + 1} of {count}
            </p>
            <button
              type="button"
              aria-label="Next photo"
              disabled={current === count - 1}
              onClick={() => setRequested(current + 1)}
              className="inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border bg-background text-foreground transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-40"
            >
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </>
      )}
    </div>
  );
}
