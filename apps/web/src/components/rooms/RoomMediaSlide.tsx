import { useRoomMediaUrl } from '../../api/queries/useRoomMedia';
import type { RoomMedia } from '../../api/clients/roomMedia';
import type { RoomMediaRoom } from './roomMediaRoom';

interface RoomMediaSlideProps {
  room: RoomMediaRoom;
  item: RoomMedia;
  /** 1-based position in the gallery and the gallery's length, for the accessible names. */
  position: number;
  count: number;
  /** Whether this is the slide on screen. A video loads and plays only while active. */
  active: boolean;
  reduceMotion: boolean;
}

/** One photo or video of the gallery. Images load for every slide; a video only while active. */
export function RoomMediaSlide({ room, item, position, count, active, reduceMotion }: RoomMediaSlideProps) {
  const isVideo = item.kind === 'video';
  const { url, isError } = useRoomMediaUrl(room.id, item.id, !isVideo || active);
  const noun = isVideo ? 'video' : 'photo';

  if (isError) {
    return (
      <p role="alert" className="text-sm text-muted-foreground">
        This {noun} could not be loaded.
      </p>
    );
  }
  if (isVideo && !active) return <div aria-hidden="true" className="h-full w-full" />;
  if (url === null) {
    return (
      <div
        role="status"
        aria-label={`Loading ${noun}`}
        className="h-full max-h-full w-full max-w-md animate-pulse rounded-md bg-muted"
      />
    );
  }
  if (isVideo) {
    return (
      <video
        src={url}
        autoPlay={!reduceMotion}
        muted
        loop
        playsInline
        controls
        preload="metadata"
        aria-label={`${room.name}, video ${position} of ${count}`}
        onClick={(event) => {
          event.currentTarget.muted = false;
        }}
        className="max-h-full max-w-full object-contain"
      />
    );
  }
  return (
    <img
      src={url}
      alt={`${room.name}, photo ${position} of ${count}`}
      className="max-h-full max-w-full object-contain"
    />
  );
}
