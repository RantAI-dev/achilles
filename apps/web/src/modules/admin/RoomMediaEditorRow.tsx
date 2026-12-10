import { Video } from 'lucide-react';
import type { RoomMedia } from '../../api/clients/roomMedia';
import { useRoomMediaUrl } from '../../api/queries/useRoomMedia';
import { Button } from '../../components/ui/button';

export interface RoomMediaEditorRowProps {
  roomId: string;
  roomName: string;
  item: RoomMedia;
  /** 0-based index in the room's order. */
  index: number;
  total: number;
  /** Whether this row asks for confirmation before it removes the item. */
  confirming: boolean;
  disabled: boolean;
  onMoveEarlier: () => void;
  onMoveLater: () => void;
  onSetCover: () => void;
  onAskRemove: () => void;
  onConfirmRemove: () => void;
  onCancelRemove: () => void;
}

const BUTTON_CLASS = 'min-h-9 px-2.5';

/** One photo or video in the room's order, with its move, cover and remove controls. */
export function RoomMediaEditorRow(props: RoomMediaEditorRowProps) {
  const { item, index, total, confirming, disabled } = props;
  const position = index + 1;
  const noun = item.kind === 'video' ? 'video' : 'photo';
  const Noun = item.kind === 'video' ? 'Video' : 'Photo';
  const canSetCover = item.kind === 'image' && !item.isCover;

  return (
    <li data-media-id={item.id} className="space-y-2 rounded-md border border-border bg-background p-2">
      <div className="flex items-center gap-3">
        <RoomMediaEditorThumb roomId={props.roomId} roomName={props.roomName} item={item} position={position} total={total} />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 text-xs font-medium text-foreground">
            <span>
              {Noun} {position}
            </span>
            {item.isCover && (
              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary">Cover</span>
            )}
          </p>
        </div>
      </div>

      {confirming ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs text-foreground">Remove this {noun} from the room?</p>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            className={BUTTON_CLASS}
            disabled={disabled}
            aria-label={`Confirm remove ${noun} ${position}`}
            onClick={props.onConfirmRemove}
          >
            Remove
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={BUTTON_CLASS}
            disabled={disabled}
            aria-label={`Keep ${noun} ${position}`}
            onClick={props.onCancelRemove}
          >
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={BUTTON_CLASS}
            disabled={disabled || index === 0}
            aria-label={`Move earlier: ${noun} ${position}`}
            onClick={props.onMoveEarlier}
          >
            Move earlier
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={BUTTON_CLASS}
            disabled={disabled || index === total - 1}
            aria-label={`Move later: ${noun} ${position}`}
            onClick={props.onMoveLater}
          >
            Move later
          </Button>
          {canSetCover && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={BUTTON_CLASS}
              disabled={disabled}
              aria-label={`Set as cover: ${noun} ${position}`}
              onClick={props.onSetCover}
            >
              Set as cover
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={`${BUTTON_CLASS} text-destructive hover:text-destructive`}
            disabled={disabled}
            aria-label={`Remove ${noun} ${position}`}
            onClick={props.onAskRemove}
          >
            Remove
          </Button>
        </div>
      )}
    </li>
  );
}

interface RoomMediaEditorThumbProps {
  roomId: string;
  roomName: string;
  item: RoomMedia;
  position: number;
  total: number;
}

function RoomMediaEditorThumb({ roomId, roomName, item, position, total }: RoomMediaEditorThumbProps) {
  const isVideo = item.kind === 'video';
  const { url } = useRoomMediaUrl(roomId, item.id, !isVideo);

  if (isVideo) {
    return (
      <div
        aria-hidden="true"
        className="flex h-12 w-16 shrink-0 flex-col items-center justify-center gap-0.5 rounded-md border border-border bg-muted text-muted-foreground"
      >
        <Video className="h-4 w-4" />
        <span className="text-[10px] font-medium">Video</span>
      </div>
    );
  }

  if (url === null) {
    return <div aria-hidden="true" className="h-12 w-16 shrink-0 animate-pulse rounded-md bg-muted" />;
  }

  return (
    <img
      src={url}
      alt={`${roomName}, photo ${position} of ${total}`}
      className="h-12 w-16 shrink-0 rounded-md border border-border object-cover"
    />
  );
}
