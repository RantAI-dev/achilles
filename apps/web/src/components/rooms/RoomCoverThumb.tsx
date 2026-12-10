import { Building2 } from 'lucide-react';
import { useRoomMediaUrl } from '../../api/queries/useRoomMedia';
import type { RoomMediaRoom } from './roomMediaRoom';

interface RoomCoverThumbProps {
  room: RoomMediaRoom;
  /** Width and height in pixels. */
  size?: number;
}

/**
 * The room's cover photo as a square thumbnail, downloaded as its small copy directly (no media list).
 * A room without a cover has no media id, so it makes no request.
 */
export function RoomCoverThumb({ room, size = 40 }: RoomCoverThumbProps) {
  const coverId = room.coverMediaId ?? null;
  const { url } = useRoomMediaUrl(room.id, coverId, true, 'thumbnail');
  const box = { width: size, height: size };

  if (url === null) {
    return (
      <div
        aria-hidden="true"
        style={box}
        className="flex shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground"
      >
        <Building2 className="h-4 w-4" />
      </div>
    );
  }

  return (
    <img
      src={url}
      alt=""
      style={box}
      className="shrink-0 rounded-md border border-border object-cover"
    />
  );
}
