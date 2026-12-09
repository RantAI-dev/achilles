import { Images } from 'lucide-react';
import { cn } from '../../lib/cn';
import type { RoomMediaRoom } from './roomMediaRoom';

interface RoomPhotosButtonProps {
  room: RoomMediaRoom;
  onOpen: () => void;
  className?: string;
}

/** Opens the room's photo gallery. Renders nothing when the room has no media. */
export function RoomPhotosButton({ room, onOpen, className }: RoomPhotosButtonProps) {
  if ((room.mediaCount ?? 0) <= 0) return null;
  return (
    <button
      type="button"
      aria-label={`View photos of ${room.name}`}
      onClick={onOpen}
      className={cn(
        'inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border bg-background text-muted-foreground transition-colors duration-150 hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
        className
      )}
    >
      <Images className="h-4 w-4" aria-hidden="true" />
    </button>
  );
}
