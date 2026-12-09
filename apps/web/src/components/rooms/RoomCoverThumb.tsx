import { Building2 } from 'lucide-react';
import { useRoomMedia, useRoomMediaUrl } from '../../api/queries/useRoomMedia';
import type { RoomMediaRoom } from './roomMediaRoom';

interface RoomCoverThumbProps {
  room: RoomMediaRoom;
  /** Width and height in pixels. */
  size?: number;
}

/**
 * The room's cover photo as a square thumbnail. The media list is read only when the room has a
 * cover, so a room without media makes no request.
 */
export function RoomCoverThumb({ room, size = 40 }: RoomCoverThumbProps) {
  const coverId = room.coverMediaId ?? null;
  const media = useRoomMedia(coverId === null ? null : room.id);
  const cover = coverId === null ? null : (media.data?.find((item) => item.id === coverId) ?? null);
  const { url } = useRoomMediaUrl(room.id, cover);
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
      alt={room.name}
      style={box}
      className="shrink-0 rounded-md border border-border object-cover"
    />
  );
}
