import React, { useRef, useState } from 'react';
import { ImagePlus } from 'lucide-react';
import type { RoomResponse } from '../../api/clients/calendar';
import { isApiError, isServerBusy } from '../../api/errors';
import {
  useAddRoomMedia,
  useRemoveRoomMedia,
  useReorderRoomMedia,
  useRoomMedia,
} from '../../api/queries/useRoomMedia';
import { RoomMediaRejectedError } from '../../api/queries/roomMediaUpload';
import { Button } from '../../components/ui/button';
import { MAX_ROOM_MEDIA, type RoomMediaRejection } from '../../lib/roomMediaLimits';
import { isSecureContextError } from '../../lib/subtleCrypto';
import { LABEL_CLASS } from './adminFormStyles';
import { RoomMediaEditorRow } from './RoomMediaEditorRow';

const ACCEPT = 'image/jpeg,image/png,image/webp,video/mp4,video/webm';

const REJECTION_TEXT: Record<RoomMediaRejection, string> = {
  type: 'Only JPEG, PNG or WebP photos and MP4 or WebM videos.',
  size: 'Photos can be up to 10 MB and videos up to 25 MB.',
  duration: 'Videos can be up to 60 seconds.',
  count: `A room can have up to ${MAX_ROOM_MEDIA} photos and videos.`,
};

interface UploadFailure {
  fileName: string;
  message: string;
}

// The server's message can carry detail meant for logs, so the editor picks its text by code.
const CODE_TEXT: Partial<Record<string, string>> = {
  unsupported_media_type: REJECTION_TEXT.type,
  payload_too_large: REJECTION_TEXT.size,
  room_media_limit_reached: REJECTION_TEXT.count,
  // The server says conflict for a file already in this room and for an archived room.
  conflict: 'This file is already in the room, or the room is archived.',
  unavailable: 'Photo and video storage is not available right now. Try again later.',
  permission_denied: 'Only an org admin can change room photos and videos.',
  not_found: 'This room or photo no longer exists. Reload the page.',
  rate_limited: 'Too many changes at once. Wait a moment and try again.',
  upstream_failed: 'The file did not reach storage. Try again.',
};

function mediaErrorText(err: unknown, fallback: string): string {
  if (err instanceof RoomMediaRejectedError) return REJECTION_TEXT[err.reason];
  if (isSecureContextError(err)) return err.message;
  // A busy `unavailable` (short Retry-After) is a lock wait that ends soon, not missing storage.
  if (isApiError(err) && err.code === 'unavailable' && isServerBusy(err)) return fallback;
  return (isApiError(err) && CODE_TEXT[err.code]) || fallback;
}

const uploadErrorText = (err: unknown) => mediaErrorText(err, 'Could not add this file. Try again.');
const actionErrorText = (err: unknown) => mediaErrorText(err, 'Could not save the change. Try again.');

interface RoomMediaEditorProps {
  room: RoomResponse;
}

/**
 * The room's photos and videos, edited in place. Each change calls the API at once; the dialog's
 * Save button only covers the room's details.
 */
export const RoomMediaEditor: React.FC<RoomMediaEditorProps> = ({ room }) => {
  const media = useRoomMedia(room.id);
  const addMedia = useAddRoomMedia(room.id);
  const reorderMedia = useReorderRoomMedia(room.id);
  const removeMedia = useRemoveRoomMedia(room.id);
  const fileInput = useRef<HTMLInputElement>(null);

  const [progress, setProgress] = useState<{ done: number; total: number; fileName: string } | null>(null);
  const [failures, setFailures] = useState<UploadFailure[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  const items = media.data ?? [];
  const busy =
    progress !== null || addMedia.isPending || reorderMedia.isPending || removeMedia.isPending;

  const uploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const list = Array.from(files);
    setFailures([]);
    setActionError(null);
    const nextFailures: UploadFailure[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const file = list[i];
      setProgress({ done: i, total: list.length, fileName: file.name });
      try {
        await addMedia.mutateAsync(file);
      } catch (err) {
        nextFailures.push({ fileName: file.name, message: uploadErrorText(err) });
        // A full room refuses every remaining file the same way, so one message is enough.
        if (err instanceof RoomMediaRejectedError && err.reason === 'count') break;
      }
    }
    setProgress(null);
    setFailures(nextFailures);
    if (fileInput.current) fileInput.current.value = '';
  };

  const reorder = (ids: string[]) => {
    setActionError(null);
    reorderMedia.mutate(ids, { onError: (err) => setActionError(actionErrorText(err)) });
  };

  const ids = items.map((item) => item.id);

  return (
    <section aria-labelledby="room-media-heading" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 id="room-media-heading" className={LABEL_CLASS}>
          Photos and videos
        </h3>
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {items.length} of {MAX_ROOM_MEDIA}
        </span>
      </div>
      <p className="text-[11px] text-muted-foreground">
        Changes here apply right away. Save only updates the room details. Photos up to 10 MB, videos up to
        25 MB and 60 seconds.
      </p>

      {media.isPending && (
        <p role="status" className="text-xs text-muted-foreground">
          Loading photos and videos...
        </p>
      )}
      {media.isError && (
        <p role="status" className="text-xs text-destructive">
          The photos and videos could not be loaded.
        </p>
      )}
      {!media.isPending && !media.isError && items.length === 0 && (
        <p className="text-xs text-muted-foreground">No photos or videos yet.</p>
      )}

      {items.length > 0 && (
        <ol className="space-y-2">
          {items.map((item, index) => (
            <RoomMediaEditorRow
              key={item.id}
              roomId={room.id}
              roomName={room.name}
              item={item}
              index={index}
              total={items.length}
              confirming={confirmingId === item.id}
              disabled={busy}
              onMoveEarlier={() => {
                const next = [...ids];
                [next[index - 1], next[index]] = [next[index], next[index - 1]];
                reorder(next);
              }}
              onMoveLater={() => {
                const next = [...ids];
                [next[index], next[index + 1]] = [next[index + 1], next[index]];
                reorder(next);
              }}
              onSetCover={() => reorder([item.id, ...ids.filter((id) => id !== item.id)])}
              onAskRemove={() => setConfirmingId(item.id)}
              onConfirmRemove={() => {
                setActionError(null);
                removeMedia.mutate(item.id, {
                  onSuccess: () => setConfirmingId(null),
                  onError: (err) => setActionError(actionErrorText(err)),
                });
              }}
              onCancelRemove={() => setConfirmingId(null)}
            />
          ))}
        </ol>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-9"
          disabled={busy}
          onClick={() => fileInput.current?.click()}
        >
          <ImagePlus className="h-4 w-4" aria-hidden="true" />
          Add photos or videos
        </Button>
        <input
          ref={fileInput}
          type="file"
          accept={ACCEPT}
          multiple
          tabIndex={-1}
          aria-label="Photos and videos to add"
          disabled={busy}
          className="hidden"
          onChange={(event) => {
            void uploadFiles(event.target.files);
          }}
        />
      </div>

      {progress && (
        <p role="status" className="text-xs text-muted-foreground">
          Uploading {progress.done + 1} of {progress.total}: {progress.fileName}
        </p>
      )}
      {failures.map((failure, index) => (
        <div key={index} role="alert" className="text-xs text-destructive">
          <p className="font-medium">{failure.fileName}</p>
          <p>{failure.message}</p>
        </div>
      ))}
      {actionError && (
        <p role="alert" className="text-xs text-destructive">
          {actionError}
        </p>
      )}
    </section>
  );
};
